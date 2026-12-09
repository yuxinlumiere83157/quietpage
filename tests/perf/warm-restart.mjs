#!/usr/bin/env node
/**
 * Warm-profile daily browser restart benchmark for Quietpage.
 *
 * Measures "browser process spawn -> first test page ready" on reusable,
 * pre-warmed profiles with no install flags on restart:
 *   - baseline  : dedicated profile warmed up with zero extensions installed
 *   - extension : dedicated profile where the unpacked extension was installed
 *                 once via the normal chrome://extensions "Load unpacked" flow
 *                 (native folder picker) and warmed up so initial ruleset
 *                 indexing is already complete.
 *
 * Preparation and first install are excluded from formal samples.
 * Formal rounds run AB/BA interleaved restarts reusing each group's profile
 * and fixed unpacked extension directory with identical launch flags, page,
 * cache policy, and timing endpoint.
 *
 * Post-timing verification checks (excluded from timing & memory):
 *   - extension group: same extension ID, version (from manifest.json), state=ENABLED,
 *     location=UNPACKED, static ruleset `anti_ad` enabled, 0 dynamic pause rules,
 *     site script scope (0 match on general page), independent DNR blocking probe,
 *     and `_metadata/generated_indexed_rulesets` reuse check.
 *   - baseline group : 0 Quietpage extensions present + probe passes unblocked.
 *
 * Runs where the extension is absent or fails post-timing validation are marked
 * `valid: false` with explicit failure reasons and excluded from valid paired
 * summaries while preserved in the raw JSON evidence.
 */

import {execFile, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import http from 'node:http';
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

import {compareAscii, createDeterministicZip} from '../../scripts/zip.mjs';
import {CdpClient} from './cdp.mjs';
import {
  ALLOWED_HOST,
  BLOCKED_HOSTS,
  PAGE_HOST,
  assessPairedDelta,
  buildInterleavedSchedule,
  detectOutliers,
  matchPatternCoversUrl,
  round2,
  summarizeMetric,
  verifyNavigationResult,
} from './lib.mjs';
import {killProcessTreeWindows, sampleWindowsProcessTreeMemory} from './win-memory.mjs';

const execFileAsync = promisify(execFile);
const PICKER_SCRIPT = fileURLToPath(new URL('../pause/picker.ps1', import.meta.url));
const DEFAULT_CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const GIF_1X1 = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);
const JSON_OK = Buffer.from('{"ok":true}');

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function normalizePath(value) {
  return String(value ?? '').replaceAll('/', '\\').toLowerCase();
}

export async function createRunDirectory(parentDir) {
  await mkdir(parentDir, {recursive: true});
  return mkdtemp(join(await realpath(parentDir), 'run-'));
}

async function canonicalPath(value) {
  try {
    const resolved = await realpath(value);
    return resolved.replace(/^\\\\\?\\/, '');
  } catch {
    return resolve(value);
  }
}

async function waitUntil(fn, timeoutMs, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(intervalMs);
  }
  return null;
}

function printUsage() {
  console.log(`Usage: node tests/perf/warm-restart.mjs [options]

Options:
  --browser <path>        Browser executable path (default: Chrome)
  --dist <dir>            Unpacked extension directory (source to copy into fixed install dir)
  --expect-version <ver>  Assert manifest.json version matches <ver> (default: no check)
  --candidate-zip <file>  Assert deterministic ZIP hash of --dist matches <file>
  --rounds <n>            Interleaved AB/BA restart pairs (default: 8, min: 1)
  --allowed-requests <n>  Allowed 3p subresources per navigation (default: 60)
  --settle-ms <ms>        Delay after page ready before memory sample (default: 200)
  --work-dir <dir>        Parent directory for a new per-run workspace
  --keep                  Keep reusable profiles and extension copy after completion
  --out <file>            Write full JSON report to file
  --text-out <file>       Write formatted text summary to file
  -h, --help              Show this help
`);
}

export function parseWarmRestartArgs(argv, env = process.env) {
  const opts = {
    browser: env.TEST_BROWSER || DEFAULT_CHROME,
    distDir: null,
    expectVersion: env.PERF_EXPECT_VERSION || null,
    candidateZip: env.PERF_CANDIDATE_ZIP ? resolve(env.PERF_CANDIDATE_ZIP) : null,
    rounds: 8,
    allowedRequests: 60,
    settleMs: 200,
    workDir: join(os.tmpdir(), 'quietpage-warm-restart'),
    keep: false,
    out: null,
    textOut: null,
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
      case '--browser':
        opts.browser = next();
        break;
      case '--dist':
        opts.distDir = resolve(next());
        break;
      case '--expect-version':
        opts.expectVersion = next();
        break;
      case '--candidate-zip':
        opts.candidateZip = resolve(next());
        break;
      case '--rounds': {
        const n = Number(next());
        if (!Number.isInteger(n) || n < 1) throw new RangeError(`--rounds must be >= 1, got: ${n}`);
        opts.rounds = n;
        break;
      }
      case '--allowed-requests': {
        const n = Number(next());
        if (!Number.isInteger(n) || n < 1) throw new RangeError(`--allowed-requests must be >= 1, got: ${n}`);
        opts.allowedRequests = n;
        break;
      }
      case '--settle-ms': {
        const n = Number(next());
        if (!Number.isInteger(n) || n < 0) throw new RangeError(`--settle-ms must be >= 0, got: ${n}`);
        opts.settleMs = n;
        break;
      }
      case '--work-dir':
        opts.workDir = resolve(next());
        break;
      case '--keep':
        opts.keep = true;
        break;
      case '--out':
        opts.out = resolve(next());
        break;
      case '--text-out':
        opts.textOut = resolve(next());
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

async function productionFiles(distDir) {
  const entries = await readdir(distDir, {withFileTypes: true});
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort(compareAscii);
}

async function inspectDist(distDir, {expectVersion = null, candidateZip = null} = {}) {
  const resolvedDist = await canonicalPath(distDir);
  const manifestPath = join(resolvedDist, 'manifest.json');
  const rulesPath = join(resolvedDist, 'anti_ad.json');
  await access(manifestPath);
  await access(rulesPath);

  const fileNames = await productionFiles(resolvedDist);
  const files = [];
  const zipInputs = [];
  let totalBytes = 0;
  for (const name of fileNames) {
    const data = await readFile(join(resolvedDist, name));
    totalBytes += data.length;
    files.push({path: name, bytes: data.length, sha256: sha256Hex(data)});
    zipInputs.push({name, data});
  }

  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (expectVersion && manifest.version !== expectVersion) {
    throw new Error(`Extension version mismatch: expected ${expectVersion}, got ${manifest.version}`);
  }

  const {buffer: zipBuffer} = createDeterministicZip(zipInputs);
  const deterministicZipSha256 = sha256Hex(zipBuffer);
  let candidateZipInfo = null;
  if (candidateZip) {
    const zipData = await readFile(candidateZip);
    const zipSha256 = sha256Hex(zipData);
    const matchesDist = zipSha256 === deterministicZipSha256;
    if (!matchesDist) {
      throw new Error(`Candidate ZIP hash mismatch: ${zipSha256} !== ${deterministicZipSha256}`);
    }
    candidateZipInfo = {
      path: resolve(candidateZip),
      bytes: zipData.length,
      sha256: zipSha256,
      matchesDist,
    };
  }

  const rules = JSON.parse(await readFile(rulesPath, 'utf8'));
  const domainSet = new Set();
  for (const rule of rules) {
    for (const d of rule?.condition?.requestDomains || []) domainSet.add(d);
  }

  return {
    distDir: resolvedDist,
    manifestName: manifest.name,
    manifestVersion: manifest.version,
    hostPermissions: Array.isArray(manifest.host_permissions) ? [...manifest.host_permissions].sort() : [],
    staticContentScripts: Array.isArray(manifest.content_scripts) ? manifest.content_scripts : [],
    rules: rules.length,
    domains: domainSet.size,
    totalBytes,
    deterministicZipSha256,
    candidateZip: candidateZipInfo,
    files,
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
  <title>Quietpage Warm Restart ${navId}</title>
</head>
<body>
  <main id="app">Quietpage Offline Warm Restart Fixture (${navId})</main>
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

function createOfflineServer({allowedRequests}) {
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
      res.end(
        buildOfflinePageHtml({
          navId,
          port,
          allowedRequests: probe ? 1 : allowedRequests,
          blockedRequests: probe ? 1 : 0,
        }),
      );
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

async function browserProcessCountForProfile(browserBinary, profileDir) {
  const exeName = basename(browserBinary).replace(/'/g, "''");
  const script = [
    "$needle = $env:WARM_PROFILE_DIR;",
    `$n = (Get-CimInstance Win32_Process -Filter "Name='${exeName}'" -ErrorAction SilentlyContinue |`,
    "  Where-Object { $_.CommandLine -and $_.CommandLine.Replace('/','\\').ToLowerInvariant().Contains($needle.Replace('/','\\').ToLowerInvariant()) } |",
    '  Measure-Object).Count; Write-Output $n',
  ].join(' ');
  const {stdout} = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: {...process.env, WARM_PROFILE_DIR: profileDir},
    windowsHide: true,
    timeout: 15000,
  });
  return Number(String(stdout).trim()) || 0;
}

export function buildWarmRestartArgs(profileDir) {
  return [
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-proxy-server',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--metrics-recording-only',
    '--host-resolver-rules=MAP * 127.0.0.1',
    '--remote-debugging-port=0',
    '--enable-logging=stderr',
    `--user-data-dir=${profileDir}`,
    '--window-size=1100,800',
    'about:blank',
  ];
}

async function launchBrowserHeaded({browserBinary, profileDir, tag}) {
  const args = buildWarmRestartArgs(profileDir);
  const tSpawn = performance.now();
  const proc = spawn(browserBinary, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  let stderr = '';
  const wsUrl = await new Promise((resolveWs, rejectWs) => {
    const timer = setTimeout(() => {
      rejectWs(new Error(`Browser did not expose DevTools in time (${tag}).\n${stderr.slice(-4000)}`));
    }, 25000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 300000) stderr = stderr.slice(-150000);
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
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
      rejectWs(new Error(`Browser exited prematurely (${tag}, code=${code}, signal=${signal}).\n${stderr.slice(-4000)}`));
    });
  });

  const tWsMs = performance.now() - tSpawn;
  const cdp = await CdpClient.connect(wsUrl);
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
  const tReadyToNavMs = performance.now() - tSpawn;

  return {proc, cdp, sid: sessionId, tSpawn, tWsMs, tReadyToNavMs};
}

async function shutdownBrowserAndVerifyGone(browser, browserBinary, profileDir) {
  if (browser?.cdp) {
    try {
      await navigate(browser.cdp, browser.sid, 'about:blank', 5000).catch(() => {});
      await browser.cdp.send('Browser.close', {}, undefined, 5000);
    } catch {
      // fall through
    }
    browser.cdp.close();
  }
  if (browser?.proc) {
    const exitPromise =
      browser.proc.exitCode !== null
        ? Promise.resolve()
        : new Promise((resolveExit) => browser.proc.once('exit', resolveExit));
    const exited = await Promise.race([
      exitPromise.then(() => true),
      delay(10000).then(() => false),
    ]);
    if (!exited) {
      await killProcessTreeWindows(browser.proc.pid);
      await delay(1000);
    }
  }
  const gone = await waitUntil(
    async () => (await browserProcessCountForProfile(browserBinary, profileDir)) === 0,
    20000,
    250,
  );
  if (!gone) {
    throw new Error(`Browser processes still hold profile after close: ${profileDir}`);
  }
}

async function evaluate(cdp, sid, expression, {awaitPromise = true, userGesture = false, timeoutMs = 20000} = {}) {
  const res = await cdp.send(
    'Runtime.evaluate',
    {expression, awaitPromise, returnByValue: true, userGesture},
    sid,
    timeoutMs,
  );
  if (res.exceptionDetails) {
    throw new Error('Evaluation failed: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
  }
  return res.result.value;
}

async function navigate(cdp, sid, url, timeoutMs = 20000) {
  const loaded = cdp.waitForEvent('Page.loadEventFired', (_params, s) => s === sid, timeoutMs);
  const res = await cdp.send('Page.navigate', {url}, sid);
  if (res.errorText) throw new Error(`Navigation failed (${url}): ${res.errorText}`);
  await loaded;
}

async function navigateAndAwaitPerfDone(cdp, sid, url, navId) {
  const donePromise = cdp.waitForEvent(
    'Runtime.bindingCalled',
    (params, s) => {
      if (s !== sid || params.name !== '__perfDone') return false;
      try {
        return JSON.parse(params.payload).navId === navId;
      } catch {
        return false;
      }
    },
    30000,
  );
  await cdp.send('Page.navigate', {url}, sid);
  const {params} = await donePromise;
  return JSON.parse(params.payload);
}

async function listExtensions(cdp, sid) {
  const info = await evaluate(cdp, sid, 'chrome.developerPrivate.getExtensionsInfo()');
  return (info || []).map((ext) => ({
    id: ext.id,
    name: ext.name,
    version: ext.version,
    state: ext.state,
    location: ext.location,
    path: ext.path,
    disableReasons: ext.disableReasons,
  }));
}

async function findExtensionByPath(cdp, sid, expectedName, fixedExtDir, {navigateFirst = false} = {}) {
  if (navigateFirst) await navigate(cdp, sid, 'chrome://extensions/');
  const wanted = normalizePath(fixedExtDir);
  const all = await listExtensions(cdp, sid);
  const byName = all.filter((e) => e.name === expectedName);
  let matched = null;
  for (const ext of byName) {
    if (normalizePath(await canonicalPath(ext.path)) === wanted) {
      matched = ext;
      break;
    }
  }
  return {matched, allByName: byName, totalExtensions: all.length};
}

async function readExtensionRuntimeState(cdp, sid, extensionId) {
  await navigate(cdp, sid, `chrome-extension://${extensionId}/popup.html`);
  return evaluate(
    cdp,
    sid,
    `Promise.all([
      chrome.scripting.getRegisteredContentScripts(),
      chrome.declarativeNetRequest.getEnabledRulesets(),
      chrome.declarativeNetRequest.getDynamicRules(),
    ]).then(([scripts, rulesets, dynamicRules]) => ({
      manifestVersion: chrome.runtime.getManifest().version,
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
  );
}

async function snapshotIndexedRulesetMetadata(extDir) {
  const rulesetDir = join(extDir, '_metadata', 'generated_indexed_rulesets');
  try {
    const names = (await readdir(rulesetDir)).sort(compareAscii);
    const entries = [];
    for (const name of names) {
      const full = join(rulesetDir, name);
      const st = await stat(full);
      if (!st.isFile()) continue;
      const buf = await readFile(full);
      entries.push({
        name,
        bytes: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        sha256: sha256Hex(buf),
      });
    }
    return {present: entries.length > 0, entries};
  } catch {
    return {present: false, entries: []};
  }
}

async function runPicker(action, {path: folderPath, profileDir, timeoutSec = 25}) {
  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    PICKER_SCRIPT,
    '-Action',
    action,
    '-ProfileDir',
    profileDir,
    '-TimeoutSec',
    String(timeoutSec),
  ];
  if (folderPath) args.push('-Path', folderPath);
  try {
    const {stdout, stderr} = await execFileAsync('powershell.exe', args, {
      timeout: (timeoutSec + 20) * 1000,
      windowsHide: true,
    });
    return {ok: /DIALOG_INSTALLED/.test(stdout), stdout: stdout.trim(), stderr: stderr.trim(), code: 0};
  } catch (err) {
    return {
      ok: false,
      stdout: String(err.stdout || '').trim(),
      stderr: String(err.stderr || err.message || '').trim(),
      code: err.code ?? -1,
    };
  }
}

async function installViaNormalLoadUnpacked({cdp, sid, profileDir, fixedExtDir, expectedName}) {
  await navigate(cdp, sid, 'chrome://extensions/');
  await evaluate(cdp, sid, 'chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true})');
  const attempts = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    await runPicker('cancel', {profileDir, timeoutSec: 2}).catch(() => {});
    evaluate(cdp, sid, 'chrome.developerPrivate.loadUnpacked({failQuietly:true}).catch(() => null)', {
      awaitPromise: false,
      userGesture: true,
      timeoutMs: 2000,
    }).catch(() => {});
    const picker = await runPicker('install', {path: fixedExtDir, profileDir, timeoutSec: 25});
    const found = picker.ok
      ? await waitUntil(async () => {
          const res = await findExtensionByPath(cdp, sid, expectedName, fixedExtDir);
          return res.matched;
        }, 20000, 250)
      : null;
    attempts.push({
      attempt,
      picker: {ok: picker.ok, code: picker.code, stdout: picker.stdout, stderr: picker.stderr},
      installed: Boolean(found),
    });
    if (found) return {extension: found, attempts};
    await runPicker('cancel', {profileDir, timeoutSec: 3}).catch(() => {});
    await delay(500);
  }
  throw new Error('Normal Load unpacked install failed. Attempts: ' + JSON.stringify(attempts, null, 2));
}

export function computeValidPairedSummary(runs) {
  const byRound = new Map();
  for (const run of runs) {
    let entry = byRound.get(run.round);
    if (!entry) {
      entry = {round: run.round, baseline: null, extension: null, order: []};
      byRound.set(run.round, entry);
    }
    entry[run.group] = run;
    entry.order.push(run.group);
  }

  const allRounds = [...byRound.values()].sort((a, b) => a.round - b.round);
  const validRounds = allRounds.filter((r) => r.baseline?.valid && r.extension?.valid);
  const invalidRounds = allRounds
    .filter((r) => !(r.baseline?.valid && r.extension?.valid))
    .map((r) => ({
      round: r.round,
      baselineValid: Boolean(r.baseline?.valid),
      baselineReasons: r.baseline?.invalidReasons || [],
      extensionValid: Boolean(r.extension?.valid),
      extensionReasons: r.extension?.invalidReasons || [],
    }));

  if (validRounds.length === 0) {
    return {
      validPairs: 0,
      totalPairs: allRounds.length,
      invalidRounds,
      metrics: null,
    };
  }

  const extractors = {
    restartToReadyMs: (r) => r.timing.restartToReadyMs,
    spawnToWsMs: (r) => r.timing.spawnToWsMs,
    pageNavMs: (r) => r.timing.pageNavMs,
    privateMiB: (r) => r.memory.privateMiB,
    workingSetMiB: (r) => r.memory.workingSetMiB,
    processCount: (r) => r.memory.processCount,
  };

  const metrics = {};
  for (const [key, getVal] of Object.entries(extractors)) {
    const baseItems = [];
    const extItems = [];
    const deltaItems = [];
    const pairs = [];
    let positiveCount = 0;
    let negativeCount = 0;
    let zeroCount = 0;

    for (const r of validRounds) {
      const bVal = getVal(r.baseline);
      const eVal = getVal(r.extension);
      const dVal = eVal - bVal;
      const dRounded = round2(dVal);
      if (dRounded > 0) positiveCount++;
      else if (dRounded < 0) negativeCount++;
      else zeroCount++;

      const orderStr = r.order.join('->');
      baseItems.push({round: r.round, group: 'baseline', value: bVal});
      extItems.push({round: r.round, group: 'extension', value: eVal});
      deltaItems.push({round: r.round, order: orderStr, value: dVal});
      pairs.push({
        round: r.round,
        order: orderStr,
        baseline: round2(bVal),
        extension: round2(eVal),
        delta: dRounded,
      });
    }

    const pairedStats = {
      ...summarizeMetric(deltaItems.map((d) => d.value)),
      positiveCount,
      negativeCount,
      zeroCount,
      outliers: detectOutliers(deltaItems),
      pairs,
    };
    metrics[key] = {
      baseline: {...summarizeMetric(baseItems.map((b) => b.value)), outliers: detectOutliers(baseItems)},
      extension: {...summarizeMetric(extItems.map((e) => e.value)), outliers: detectOutliers(extItems)},
      pairedDelta: pairedStats,
      assessment: assessPairedDelta(pairedStats),
    };
  }

  return {
    validPairs: validRounds.length,
    totalPairs: allRounds.length,
    invalidRounds,
    metrics,
  };
}

function formatSigned(val, unit) {
  const sign = val > 0 ? '+' : '';
  return `${sign}${val} ${unit}`;
}

export function formatWarmRestartReport(report) {
  const {meta, config, setup, pairedSummary, runs} = report;
  const lines = [];
  lines.push('=== Quietpage Warm-Profile Browser Restart Benchmark (Windows Local) ===');
  lines.push(`Timestamp       : ${meta.timestamp}`);
  lines.push(`Host OS         : ${meta.os} | Node ${meta.nodeVersion}`);
  lines.push(`CPU / RAM       : ${meta.cpuModel} (${meta.cpuCores} logical cores) | ${meta.totalMemGiB} GiB RAM`);
  lines.push(`Browser Binary  : ${meta.browserBinary}`);
  lines.push(
    `Browser Version : ${meta.browserVersion.product} (revision ${meta.browserVersion.revision}, V8 ${meta.browserVersion.jsVersion})`,
  );
  lines.push(
    `Extension Dist  : ${meta.distStats.distDir} (v${meta.distStats.manifestVersion}, ${meta.distStats.rules} rules, ${meta.distStats.domains} domains, ${meta.distStats.totalBytes} bytes)`,
  );
  lines.push(`Artifact ZIP    : sha256=${meta.distStats.deterministicZipSha256}`);
  if (meta.distStats.candidateZip) {
    lines.push(
      `Candidate ZIP   : ${meta.distStats.candidateZip.path} (sha256=${meta.distStats.candidateZip.sha256}, match=${meta.distStats.candidateZip.matchesDist})`,
    );
  }
  lines.push('');
  lines.push('--- Preparation & Install (Excluded from Formal Samples) ---');
  lines.push(`Install Method  : ${setup.extension.installMethod}`);
  lines.push(
    `Installed Ext   : id=${setup.extension.extension.id}, version=${setup.extension.extension.version}, state=${setup.extension.extension.state}, location=${setup.extension.extension.location}`,
  );
  lines.push(`Fixed Ext Path  : ${setup.extension.fixedExtDir}`);
  lines.push(`Baseline Profile: ${setup.baseline.profileDir}`);
  lines.push(`Ext Profile     : ${setup.extension.profileDir}`);
  lines.push(
    `Initial Ruleset : enabledRulesets=[${setup.extension.runtimeState.rulesets.join(', ')}], dynamicRules=${setup.extension.runtimeState.dynamicRulesCount}, indexedFiles=${setup.extension.indexedRulesetAfterSetup.entries.length}`,
  );
  lines.push(
    `Setup DNR Probe : allowedHits=${setup.extension.dnrProbe.allowedHits}, blockedHits=${setup.extension.dnrProbe.blockedHits}, blockedFailed=${setup.extension.dnrProbe.blockedFailed}`,
  );
  lines.push('');
  lines.push('--- Formal Restart Protocol ---');
  lines.push(`Schedule        : ${config.rounds} AB/BA pairs (${config.executionOrder.join(' -> ')})`);
  lines.push(`Launch Args     : ${config.launchArgsTemplate.join(' ')}`);
  lines.push(`Workload / Nav  : 1 document + ${config.allowedRequests} allowed 3p (${ALLOWED_HOST}) + 0 blocked (Cache-Control: no-store)`);
  lines.push(`Timing Endpoint : spawn(browser) -> first test page load + all ${config.allowedRequests} subresources settled (__perfDone)`);
  lines.push(`Valid Pairs     : ${pairedSummary.validPairs} / ${pairedSummary.totalPairs}`);
  if (pairedSummary.invalidRounds.length > 0) {
    lines.push(`Invalid Rounds  : ${JSON.stringify(pairedSummary.invalidRounds)}`);
  }

  const extRuns = runs.filter((r) => r.group === 'extension');
  const reusedCount = extRuns.filter((r) => r.postChecks?.indexedRulesetReused === true).length;
  const dnrVerified = extRuns.filter(
    (r) => r.postChecks?.dnrProbe?.blockedHits === 0 && r.postChecks?.dnrProbe?.blockedFailed === 1,
  ).length;
  lines.push(`Ext Post-Checks : valid=${extRuns.filter((r) => r.valid).length}/${extRuns.length}, dnrProbePass=${dnrVerified}/${extRuns.length}, indexedRulesetReused=${reusedCount}/${extRuns.length}`);
  lines.push('');

  if (pairedSummary.metrics) {
    lines.push('--- Valid Paired Summary (Extension - Baseline) ---');
    const items = [
      ['restartToReadyMs', 'Warm-Profile Restart (spawn -> first test page ready)', 'ms'],
      ['spawnToWsMs', 'Diagnostic: spawn -> DevTools WS ready', 'ms'],
      ['pageNavMs', 'Diagnostic: Page.navigate -> first test page ready', 'ms'],
      ['privateMiB', 'Process Tree Private Bytes (post-restart + settle)', 'MiB'],
      ['workingSetMiB', 'Process Tree Working Set (post-restart + settle)', 'MiB'],
      ['processCount', 'Process Count (process tree)', 'procs'],
    ];
    for (const [key, label, unit] of items) {
      const m = pairedSummary.metrics[key];
      const d = m.pairedDelta;
      const a = m.assessment;
      lines.push('');
      lines.push(`[${label}]`);
      lines.push(
        `  baseline  : median=${m.baseline.median} ${unit}, IQR=${m.baseline.iqr} (min=${m.baseline.min}, max=${m.baseline.max}), raw=[${m.baseline.raw.join(', ')}]`,
      );
      lines.push(
        `  extension : median=${m.extension.median} ${unit}, IQR=${m.extension.iqr} (min=${m.extension.min}, max=${m.extension.max}), raw=[${m.extension.raw.join(', ')}]`,
      );
      lines.push(
        `  paired Δ  : n=${d.n}, median=${formatSigned(d.median, unit)}, IQR=${d.iqr} [Q1=${d.q1}, Q3=${d.q3}], min=${d.min}, max=${d.max}, signs=(+${d.positiveCount}/-${d.negativeCount}/0:${d.zeroCount}), signTestP=${a.signTestP}`,
      );
      lines.push(`              rawΔ=[${d.raw.join(', ')}]`);
      const anomalyParts = [];
      if (m.baseline.outliers.outliers.length) {
        anomalyParts.push(`baseline: ${m.baseline.outliers.outliers.map((o) => `r${o.round}=${o.value}(${o.direction})`).join(', ')}`);
      }
      if (m.extension.outliers.outliers.length) {
        anomalyParts.push(`extension: ${m.extension.outliers.outliers.map((o) => `r${o.round}=${o.value}(${o.direction})`).join(', ')}`);
      }
      if (d.outliers.outliers.length) {
        anomalyParts.push(`delta: ${d.outliers.outliers.map((o) => `r${o.round}=${o.value}(${o.direction})`).join(', ')}`);
      }
      lines.push(`  anomalies : ${anomalyParts.length ? anomalyParts.join('; ') : 'none (Tukey 1.5xIQR)'}`);
      lines.push(`  verdict   : ${a.verdict}`);
    }
  }

  lines.push('');
  lines.push('--- Per-Run Raw Table ---');
  lines.push('  round | slot | group     | valid | readyMs | wsMs    | navMs  | privMiB | wsMiB  | procs | extIdOk | dnrOk | idxReused | reasons');
  for (const r of runs) {
    const extOk = r.group === 'extension' ? String(Boolean(r.postChecks?.sameExtensionIdentity)) : '-';
    const dnrOk = String(Boolean(r.postChecks?.dnrProbeOk));
    const idxOk = r.group === 'extension' ? String(r.postChecks?.indexedRulesetReused ?? 'n/a') : '-';
    lines.push(
      `  ${String(r.round).padStart(5)} | ${String(r.slot).padStart(4)} | ${r.group.padEnd(9)} | ${String(r.valid).padEnd(5)} | ${String(r.timing.restartToReadyMs).padStart(7)} | ${String(r.timing.spawnToWsMs).padStart(7)} | ${String(r.timing.pageNavMs).padStart(6)} | ${String(r.memory.privateMiB).padStart(7)} | ${String(r.memory.workingSetMiB).padStart(6)} | ${String(r.memory.processCount).padStart(5)} | ${extOk.padEnd(7)} | ${dnrOk.padEnd(5)} | ${idxOk.padEnd(9)} | ${r.invalidReasons.join('; ') || 'ok'}`,
    );
  }
  return lines.join('\n');
}

async function runWarmupNavs({cdp, sid, server, port, group, allowedRequests}) {
  const results = [];
  for (let i = 1; i <= 2; i++) {
    if (i > 1) await navigate(cdp, sid, 'about:blank');
    const navId = `setup-${group}-warm${i}`;
    server.resetNav(navId);
    const url = `http://${PAGE_HOST}:${port}/?nav=${encodeURIComponent(navId)}`;
    const pageResult = await navigateAndAwaitPerfDone(cdp, sid, url, navId);
    const serverCounts = server.getCounts(navId);
    verifyNavigationResult({
      group,
      navId,
      expectedAllowed: allowedRequests,
      expectedBlocked: 0,
      pageResult,
      serverCounts,
    });
    results.push({navId, pageResult, serverCounts});
  }
  return results;
}

async function runDnrProbe({cdp, sid, server, port, navId, group}) {
  server.resetNav(navId);
  const url = `http://${PAGE_HOST}:${port}/?nav=${encodeURIComponent(navId)}&verify=1`;
  const pageResult = await navigateAndAwaitPerfDone(cdp, sid, url, navId);
  const serverCounts = server.getCounts(navId);
  let ok = false;
  let error = null;
  try {
    verifyNavigationResult({
      group,
      navId,
      expectedAllowed: 1,
      expectedBlocked: 1,
      pageResult,
      serverCounts,
    });
    ok = true;
  } catch (err) {
    error = err.message;
  }
  return {
    ok,
    error,
    navId,
    allowedHits: serverCounts.allowedHits,
    blockedHits: serverCounts.blockedHits,
    blockedLoaded: pageResult.blockedLoaded,
    blockedFailed: pageResult.blockedFailed,
  };
}

async function main() {
  const opts = parseWarmRestartArgs(process.argv.slice(2), process.env);
  if (opts.help) {
    printUsage();
    return;
  }
  if (process.platform !== 'win32') {
    throw new Error('warm-restart.mjs requires Windows (win32).');
  }
  if (!opts.distDir) {
    throw new Error('--dist <dir> is required.');
  }
  await access(opts.browser);
  const distStats = await inspectDist(opts.distDir, {
    expectVersion: opts.expectVersion,
    candidateZip: opts.candidateZip,
  });

  const workDir = await createRunDirectory(opts.workDir);
  const fixedExtDirRaw = join(workDir, 'ext');
  const baselineProfileRaw = join(workDir, 'profile-baseline');
  const extensionProfileRaw = join(workDir, 'profile-extension');
  await mkdir(fixedExtDirRaw, {recursive: true});
  await mkdir(baselineProfileRaw, {recursive: true});
  await mkdir(extensionProfileRaw, {recursive: true});

  for (const name of await productionFiles(distStats.distDir)) {
    await copyFile(join(distStats.distDir, name), join(fixedExtDirRaw, name));
  }
  const fixedExtDir = await canonicalPath(fixedExtDirRaw);
  const baselineProfileDir = await canonicalPath(baselineProfileRaw);
  const extensionProfileDir = await canonicalPath(extensionProfileRaw);

  const server = createOfflineServer({allowedRequests: opts.allowedRequests});
  const port = await server.start();
  let browserVersion = null;
  let setup = null;
  const runs = [];

  try {
    // ---------------------------------------------------------------------
    // Phase 1: Setup baseline profile (excluded from formal samples)
    // ---------------------------------------------------------------------
    process.stderr.write('[warm-restart] Phase 1: preparing baseline profile...\n');
    let browser = await launchBrowserHeaded({
      browserBinary: opts.browser,
      profileDir: baselineProfileDir,
      tag: 'setup-baseline',
    });
    try {
      browserVersion = await browser.cdp.send('Browser.getVersion');
      const baseWarmup = await runWarmupNavs({
        cdp: browser.cdp,
        sid: browser.sid,
        server,
        port,
        group: 'baseline',
        allowedRequests: opts.allowedRequests,
      });
      const baseProbe = await runDnrProbe({
        cdp: browser.cdp,
        sid: browser.sid,
        server,
        port,
        navId: 'setup-baseline-verify',
        group: 'baseline',
      });
      if (!baseProbe.ok) throw new Error(`Baseline setup probe failed: ${baseProbe.error}`);
      const baseExts = await findExtensionByPath(
        browser.cdp,
        browser.sid,
        distStats.manifestName,
        fixedExtDir,
        {navigateFirst: true},
      );
      if (baseExts.allByName.length !== 0) {
        throw new Error(`Unexpected Quietpage extension in baseline profile: ${JSON.stringify(baseExts.allByName)}`);
      }
      setup = {
        baseline: {
          profileDir: baselineProfileDir,
          warmupNavsCompleted: baseWarmup.length,
          dnrProbe: baseProbe,
          quietpageCount: baseExts.allByName.length,
        },
        extension: null,
      };
    } finally {
      await shutdownBrowserAndVerifyGone(browser, opts.browser, baselineProfileDir);
    }

    // ---------------------------------------------------------------------
    // Phase 2: Setup extension profile via normal Load unpacked (excluded)
    // ---------------------------------------------------------------------
    process.stderr.write('[warm-restart] Phase 2: installing the extension via normal Load unpacked & warming up...\n');
    browser = await launchBrowserHeaded({
      browserBinary: opts.browser,
      profileDir: extensionProfileDir,
      tag: 'setup-extension',
    });
    let installedExt = null;
    let initialIndexedSnapshot = null;
    try {
      const installed = await installViaNormalLoadUnpacked({
        cdp: browser.cdp,
        sid: browser.sid,
        profileDir: extensionProfileDir,
        fixedExtDir,
        expectedName: distStats.manifestName,
      });
      installedExt = installed.extension;
      if (installedExt.version !== distStats.manifestVersion || installedExt.state !== 'ENABLED') {
        throw new Error(`Installed extension unexpected state/version: ${JSON.stringify(installedExt)}`);
      }

      // Wait for service worker startup & static ruleset + site scripts registration
      const runtimeState = await waitUntil(async () => {
        const st = await readExtensionRuntimeState(browser.cdp, browser.sid, installedExt.id);
        const ids = st.scripts.map((s) => s.id);
        if (st.rulesets.includes('anti_ad') && ids.includes('msn:js') && ids.includes('trademe:css')) {
          return st;
        }
        return null;
      }, 15000, 300);
      if (!runtimeState) {
        throw new Error('Extension did not finish initial ruleset/script registration during setup.');
      }

      const extWarmup = await runWarmupNavs({
        cdp: browser.cdp,
        sid: browser.sid,
        server,
        port,
        group: 'extension',
        allowedRequests: opts.allowedRequests,
      });
      const extProbe = await runDnrProbe({
        cdp: browser.cdp,
        sid: browser.sid,
        server,
        port,
        navId: 'setup-extension-verify',
        group: 'extension',
      });
      if (!extProbe.ok) throw new Error(`Extension setup DNR probe failed: ${extProbe.error}`);

      // Give browser a moment to flush indexed rulesets before clean quit
      await delay(500);
      initialIndexedSnapshot = await snapshotIndexedRulesetMetadata(fixedExtDir);

      setup.extension = {
        profileDir: extensionProfileDir,
        fixedExtDir,
        installMethod: 'chrome://extensions Load unpacked (native directory picker via picker.ps1)',
        attempts: installed.attempts,
        extension: installedExt,
        runtimeState,
        warmupNavsCompleted: extWarmup.length,
        dnrProbe: extProbe,
        indexedRulesetAfterSetup: initialIndexedSnapshot,
      };
    } finally {
      await shutdownBrowserAndVerifyGone(browser, opts.browser, extensionProfileDir);
    }

    // Re-snapshot indexed rulesets right after clean shutdown (in case flushed on exit)
    initialIndexedSnapshot = await snapshotIndexedRulesetMetadata(fixedExtDir);
    setup.extension.indexedRulesetAfterCleanExit = initialIndexedSnapshot;

    // ---------------------------------------------------------------------
    // Phase 3: Formal AB/BA interleaved restarts (no install flags)
    // ---------------------------------------------------------------------
    const schedule = buildInterleavedSchedule(opts.rounds);
    for (const step of schedule) {
      const profileDir = step.group === 'extension' ? extensionProfileDir : baselineProfileDir;
      process.stderr.write(
        `[warm-restart] round ${step.round}/${opts.rounds} slot ${step.slot}/2 (${step.group})...\n`,
      );

      // Verify previous dedicated browser process trees are completely gone before launching
      const preBaseProcs = await browserProcessCountForProfile(opts.browser, baselineProfileDir);
      const preExtProcs = await browserProcessCountForProfile(opts.browser, extensionProfileDir);
      if (preBaseProcs !== 0 || preExtProcs !== 0) {
        throw new Error(
          `Dedicated browser processes still alive before launch (baseline=${preBaseProcs}, extension=${preExtProcs})`,
        );
      }

      const invalidReasons = [];
      let launch = null;
      try {
        launch = await launchBrowserHeaded({
          browserBinary: opts.browser,
          profileDir,
          tag: `r${step.round}-s${step.slot}-${step.group}`,
        });
        const navId = `r${step.round}-s${step.slot}-${step.group}-restart`;
        server.resetNav(navId);
        const testUrl = `http://${PAGE_HOST}:${port}/?nav=${encodeURIComponent(navId)}`;
        const tNav0 = performance.now();
        const pageResult = await navigateAndAwaitPerfDone(launch.cdp, launch.sid, testUrl, navId);
        const tDone = performance.now();
        const restartToReadyMs = round2(tDone - launch.tSpawn);
        const pageNavMs = round2(tDone - tNav0);
        const spawnToWsMs = round2(launch.tWsMs);
        const serverCounts = server.getCounts(navId);

        try {
          verifyNavigationResult({
            group: step.group,
            navId,
            expectedAllowed: opts.allowedRequests,
            expectedBlocked: 0,
            pageResult,
            serverCounts,
          });
        } catch (err) {
          invalidReasons.push(`nav_verify_failed: ${err.message}`);
        }

        if (opts.settleMs > 0) await delay(opts.settleMs);
        const memoryRaw = await sampleWindowsProcessTreeMemory(launch.proc.pid);
        const memory = {
          processCount: memoryRaw.processCount,
          workingSetMiB: round2(memoryRaw.workingSetMiB),
          privateMiB: round2(memoryRaw.privateMiB),
        };

        // Post-timing verification (excluded from timing & memory)
        const postChecks = {};
        if (step.group === 'extension') {
          const found = await findExtensionByPath(
            launch.cdp,
            launch.sid,
            distStats.manifestName,
            fixedExtDir,
            {navigateFirst: true},
          );
          const extInfo = found.matched;
          postChecks.extensionInfo = extInfo;
          postChecks.allQuietpageEntries = found.allByName;

          const sameId = Boolean(extInfo && extInfo.id === installedExt.id);
          const sameVer = Boolean(extInfo && extInfo.version === distStats.manifestVersion);
          const enabled = Boolean(extInfo && extInfo.state === 'ENABLED');
          const unpacked = Boolean(extInfo && extInfo.location === 'UNPACKED');
          const samePath = Boolean(
            extInfo && normalizePath(await canonicalPath(extInfo.path)) === normalizePath(fixedExtDir),
          );
          postChecks.sameExtensionIdentity = sameId && sameVer && enabled && unpacked && samePath;

          if (!extInfo) {
            invalidReasons.push('extension_absent_after_restart');
          } else {
            if (!sameId) invalidReasons.push(`extension_id_changed: ${extInfo.id} !== ${installedExt.id}`);
            if (!sameVer) invalidReasons.push(`extension_version_mismatch: ${extInfo.version}`);
            if (!enabled) invalidReasons.push(`extension_not_enabled: ${extInfo.state}`);
            if (!unpacked) invalidReasons.push(`extension_location_unexpected: ${extInfo.location}`);
            if (!samePath) invalidReasons.push(`extension_path_mismatch: ${extInfo.path}`);
          }

          if (extInfo && enabled) {
            try {
              const rt = await readExtensionRuntimeState(launch.cdp, launch.sid, extInfo.id);
              postChecks.runtimeState = rt;
              if (!rt.rulesets.includes('anti_ad')) {
                invalidReasons.push(`static_ruleset_missing: ${JSON.stringify(rt.rulesets)}`);
              }
              if (rt.dynamicRulesCount !== 0) {
                invalidReasons.push(`unexpected_dynamic_rules: ${rt.dynamicRulesCount}`);
              }
              let generalMatched = false;
              for (const sc of rt.scripts) {
                for (const pat of sc.matches) {
                  if (matchPatternCoversUrl(pat, testUrl)) generalMatched = true;
                }
              }
              postChecks.generalPageMatched = generalMatched;
              if (generalMatched) invalidReasons.push('site_script_matched_general_page');
            } catch (err) {
              invalidReasons.push(`runtime_state_check_failed: ${err.message}`);
            }
          }

          const probe = await runDnrProbe({
            cdp: launch.cdp,
            sid: launch.sid,
            server,
            port,
            navId: `${navId}-verify`,
            group: 'extension',
          });
          postChecks.dnrProbe = probe;
          postChecks.dnrProbeOk = probe.ok;
          if (!probe.ok) invalidReasons.push(`dnr_probe_failed: ${probe.error}`);

          const idxSnap = await snapshotIndexedRulesetMetadata(fixedExtDir);
          postChecks.indexedRuleset = idxSnap;
          postChecks.indexedRulesetReused =
            initialIndexedSnapshot.present &&
            idxSnap.present &&
            JSON.stringify(idxSnap.entries) === JSON.stringify(initialIndexedSnapshot.entries);
        } else {
          const found = await findExtensionByPath(
            launch.cdp,
            launch.sid,
            distStats.manifestName,
            fixedExtDir,
            {navigateFirst: true},
          );
          postChecks.quietpageCount = found.allByName.length;
          if (found.allByName.length !== 0) {
            invalidReasons.push(`baseline_has_unexpected_extension: ${found.allByName.length}`);
          }
          const probe = await runDnrProbe({
            cdp: launch.cdp,
            sid: launch.sid,
            server,
            port,
            navId: `${navId}-verify`,
            group: 'baseline',
          });
          postChecks.dnrProbe = probe;
          postChecks.dnrProbeOk = probe.ok;
          if (!probe.ok) invalidReasons.push(`baseline_probe_failed: ${probe.error}`);
        }

        runs.push({
          round: step.round,
          slot: step.slot,
          group: step.group,
          valid: invalidReasons.length === 0,
          invalidReasons,
          preLaunchProcessCount: {baseline: preBaseProcs, extension: preExtProcs},
          timing: {
            restartToReadyMs,
            spawnToWsMs,
            readyToNavMs: round2(launch.tReadyToNavMs),
            pageNavMs,
          },
          pageResult,
          serverCounts,
          memory,
          postChecks,
        });
      } finally {
        if (launch) {
          await shutdownBrowserAndVerifyGone(launch, opts.browser, profileDir);
        }
      }
    }
  } finally {
    await server.close();
    if (!opts.keep) {
      await rm(workDir, {recursive: true, force: true}).catch(() => {});
    }
  }

  const pairedSummary = computeValidPairedSummary(runs);
  const cpus = os.cpus();
  const report = {
    meta: {
      timestamp: new Date().toISOString(),
      os: `${os.type()} ${os.release()} (${os.arch()})`,
      nodeVersion: process.version,
      cpuModel: cpus[0]?.model?.trim() || 'unknown',
      cpuCores: cpus.length,
      totalMemGiB: round2(os.totalmem() / 1024 ** 3),
      browserBinary: opts.browser,
      browserVersion,
      distStats,
    },
    config: {
      rounds: opts.rounds,
      allowedRequests: opts.allowedRequests,
      blockedRequests: 0,
      settleMs: opts.settleMs,
      executionOrder: buildInterleavedSchedule(opts.rounds).map((s) => `${s.round}:${s.group}`),
      launchArgsTemplate: buildWarmRestartArgs('<reusableProfile>'),
      cachePolicy: {
        profileReuse: 'Two dedicated reusable profiles warmed up once before formal sampling; zero install flags on restart.',
        httpCache: 'All offline server responses set Cache-Control: no-store, no-cache, must-revalidate and Pragma: no-cache; fetch() uses cache: "no-store".',
        extensionInstall: 'Installed once via normal chrome://extensions Load unpacked flow; never reinstalled or rebuilt during formal restarts.',
      },
      unexpectedGlobalHits: server.getUnexpectedGlobal(),
    },
    setup,
    pairedSummary,
    runs,
  };

  const textReport = formatWarmRestartReport(report);
  if (opts.out) {
    await mkdir(dirname(opts.out), {recursive: true});
    await writeFile(opts.out, JSON.stringify(report, null, 2), 'utf8');
  }
  if (opts.textOut) {
    await mkdir(dirname(opts.textOut), {recursive: true});
    await writeFile(opts.textOut, textReport + '\n', 'utf8');
  }
  console.log(textReport);

  if (pairedSummary.validPairs === 0) {
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[warm-restart] FAILED:', err);
    process.exitCode = 1;
  });
}
