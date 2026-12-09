#!/usr/bin/env node
/**
 * Chrome site-pause restart persistence reproduction harness.
 *
 * Reproduces: after Chrome restarts, a paused site's main-frame or sub-frame
 * requests are not all released.
 *
 * Two groups, deliberately kept apart:
 *   normal - the extension is installed once through Chrome's own
 *            chrome://extensions "Load unpacked" flow (native directory picker),
 *            enabled, then Chrome is fully quit and relaunched with no install
 *            flags and the same profile + same extension path.
 *   cdp    - the extension is installed with the DevTools Protocol
 *            Extensions.loadUnpacked command, then Chrome is restarted the same way.
 *
 * The harness never rewrites pause rules itself and never skips a failing
 * request: the pause is created by the shipped popup code, the assertions are
 * fixed up front, and every request outcome (server hit + page-level
 * load/error) is recorded for both the main frame and the child frame.
 *
 * Usage (from the repository root):
 *   node tests/pause/restart-persistence.mjs --group normal
 *   node tests/pause/restart-persistence.mjs --group cdp
 *   node tests/pause/restart-persistence.mjs --group normal,cdp
 *
 * Options:
 *   --group <list>      normal | cdp | normal,cdp   (default: normal)
 *   --browser <path>    Chrome binary (default: standard Chrome install)
 *   --work-dir <dir>    scratch directory (default: <tmp>/quietpage-pause-restart)
 *   --keep              keep the temporary Chrome profiles and build output
 *   --json-only         print only the evidence JSON
 *
 * Requirements: Windows with an interactive desktop session (the normal group
 * drives Chrome's native folder picker), Chrome 158 verified.
 */

import {execFile, spawn} from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import {mkdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {CdpClient} from '../perf/cdp.mjs';

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const pickerScript = fileURLToPath(new URL('./picker.ps1', import.meta.url));
const DEFAULT_BROWSER = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const EXTENSION_NAME = 'Quietpage';
const BLOCKED_HOSTS = ['0.up.qingdaonews.com', '1.win7china.com'];
const MAIN_BLOCKED_HOST = BLOCKED_HOSTS[0];
const INNER_BLOCKED_HOST = BLOCKED_HOSTS[1];
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    groups: ['normal'],
    browser: process.env.RESTART_BROWSER || DEFAULT_BROWSER,
    workDir: join(os.tmpdir(), 'quietpage-pause-restart'),
    keep: false,
    jsonOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--group' || arg === '--groups') {
      const value = next();
      const groups = value.split(',').map((s) => s.trim()).filter(Boolean);
      for (const group of groups) {
        if (group !== 'normal' && group !== 'cdp') throw new Error(`Unknown group: ${group}`);
      }
      opts.groups = [...new Set(groups)];
    } else if (arg === '--browser') {
      opts.browser = resolve(next());
    } else if (arg === '--work-dir') {
      opts.workDir = resolve(next());
    } else if (arg === '--keep') {
      opts.keep = true;
    } else if (arg === '--json-only') {
      opts.jsonOnly = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node tests/pause/restart-persistence.mjs --group normal|cdp|normal,cdp [--browser <path>] [--work-dir <dir>] [--keep] [--json-only]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function normalizePath(value) {
  return String(value ?? '').replaceAll('/', '\\').toLowerCase();
}

// Chrome reports canonical long paths for the user profile directory while
// os.tmpdir() can use its 8.3 short form (e.g. USER~1). Compare the real
// paths, not the spellings.
async function canonicalPath(value) {
  try {
    const resolved = await realpath(value);
    return resolved.replace(/^\\\\\?\\/, '');
  } catch {
    return value;
  }
}

function normalizeOrigin(origin) {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
}

function excludeMatchForOrigin(origin) {
  return normalizeOrigin(origin) + '/*';
}

async function waitUntil(fn, timeoutMs, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await delay(intervalMs);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fixture page server
//
// The paused site (pause.test) contains one image to the blocked host and one
// iframe (frame.test) that requests a second image from the blocked host. The
// server counts document and image hits separately so "main frame released,
// child frame still blocked" (and vice versa) is directly visible.
// ---------------------------------------------------------------------------

function createFixtureServer() {
  const counters = emptyCounters();
  let port = 0;
  const server = http.createServer((req, res) => {
    const host = req.headers.host || '';
    const hostname = (() => {
      try { return new URL(`http://${host}`).hostname; } catch { return ''; }
    })();
    const {pathname} = new URL(req.url, 'http://localhost');
    res.setHeader('Cache-Control', 'no-store');

    if (hostname === 'pause.test' && pathname === '/') {
      counters.mainDoc++;
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(mainHtml(port));
      return;
    }
    if (hostname === 'pause.test' && pathname === '/feed.json') {
      counters.feed++;
      res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
      res.end(JSON.stringify({items: [{id: 1, type: 'post'}, {id: 2, type: 'ad'}]}));
      return;
    }
    if (hostname === 'pause.test' && pathname === '/favicon.ico') {
      counters.favicon++;
      res.writeHead(204);
      res.end();
      return;
    }
    if (hostname === 'frame.test' && pathname === '/child') {
      counters.childDoc++;
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(childHtml(port));
      return;
    }
    if (hostname === MAIN_BLOCKED_HOST && pathname === '/frame.html') {
      counters.blockedFrameDoc++;
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(blockedFrameHtml(port));
      return;
    }
    if (hostname === INNER_BLOCKED_HOST && pathname === '/frame-inner.gif') {
      counters.blockedFrameInnerGif++;
      res.writeHead(200, {'Content-Type': 'image/gif', 'Cache-Control': 'no-store'});
      res.end(GIF);
      return;
    }
    if ((hostname === MAIN_BLOCKED_HOST) && pathname.endsWith('.gif')) {
      if (pathname.includes('/main.gif')) counters.mainGif++;
      else if (pathname.includes('/child.gif')) counters.childGif++;
      else counters.other.push(`${host}${pathname}`);
      res.writeHead(200, {'Content-Type': 'image/gif', 'Cache-Control': 'no-store'});
      res.end(GIF);
      return;
    }
    counters.other.push(`${host}${pathname}`);
    res.writeHead(404, {'Content-Type': 'text/plain'});
    res.end('not found');
  });

  return {
    get port() { return port; },
    async listen() {
      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      port = server.address().port;
      return port;
    },
    async close() {
      await new Promise((resolveClose) => server.close(resolveClose));
    },
    reset() {
      Object.assign(counters, emptyCounters());
    },
    snapshot() {
      return structuredClone(counters);
    },
  };
}

function emptyCounters() {
  // `other` is capped so an unexpected Chrome request cannot grow the evidence
  // unboundedly.
  return {
    mainDoc: 0,
    childDoc: 0,
    feed: 0,
    mainGif: 0,
    childGif: 0,
    blockedFrameDoc: 0,
    blockedFrameInnerGif: 0,
    favicon: 0,
    other: [],
  };
}

function mainHtml(port) {
  return `<!doctype html><meta charset="utf-8"><title>pause target</title>
<div id="ad-card" class="ad-card">Sponsored</div>
<img id="main-img" data-src="http://${MAIN_BLOCKED_HOST}:${port}/main.gif?phase=PHASE">
<iframe id="child-frame" data-src="http://frame.test:${port}/child?phase=PHASE"></iframe>
<iframe id="blocked-frame" data-src="http://${MAIN_BLOCKED_HOST}:${port}/frame.html?phase=PHASE"></iframe>
<script>
  window.__observed = {main: null, child: null, childDoc: null, blockedFrame: null, blockedFrameDoc: null, feed: null, displays: null, settled: false, timedOut: false};
  const observed = window.__observed;
  // Attach listeners before assigning src: a DNR-blocked image can fail during
  // parsing, before a later <script> would get a chance to observe the error.
  const mainImg = document.getElementById('main-img');
  mainImg.addEventListener('load', () => { observed.main = 'load'; maybeSettle(); });
  mainImg.addEventListener('error', () => { observed.main = 'error'; maybeSettle(); });
  mainImg.src = mainImg.dataset.src;
  addEventListener('message', (event) => {
    const data = event.data || {};
    if (data.type === 'child-image') { observed.child = data.value; maybeSettle(); }
    if (data.type === 'blocked-frame-image') { observed.blockedFrame = data.value; maybeSettle(); }
  });
  const frame = document.getElementById('child-frame');
  frame.addEventListener('load', () => { observed.childDoc = 'load'; });
  frame.addEventListener('error', () => { observed.childDoc = 'error'; });
  frame.src = frame.dataset.src;
  const blockedFrame = document.getElementById('blocked-frame');
  blockedFrame.addEventListener('load', () => { observed.blockedFrameDoc = 'load'; });
  blockedFrame.addEventListener('error', () => { observed.blockedFrameDoc = 'error'; });
  blockedFrame.src = blockedFrame.dataset.src;
  fetch('/feed.json?phase=PHASE', {cache: 'no-store'})
    .then((r) => r.json())
    .then((json) => { observed.feed = (json.items || []).map((item) => item.type); maybeSettle(); })
    .catch((error) => { observed.feed = 'fetch-error:' + error.name; maybeSettle(); });
  function maybeSettle() {
    if (observed.settled) return;
    if (observed.main && observed.child && observed.blockedFrame && observed.feed) {
      observed.displays = getComputedStyle(document.getElementById('ad-card')).display;
      observed.settled = true;
    }
  }
  // A DNR-blocked sub-frame document never runs its own script; record that as
  // "absent" instead of waiting for the timeout.
  setTimeout(() => {
    if (observed.blockedFrame === null) { observed.blockedFrame = 'absent'; maybeSettle(); }
  }, 4500);
  setTimeout(() => {
    if (observed.settled) return;
    observed.timedOut = true;
    observed.displays = getComputedStyle(document.getElementById('ad-card')).display;
    observed.settled = true;
  }, 8000);
</script>`;
}

function blockedFrameHtml(port) {
  return `<!doctype html><meta charset="utf-8"><title>blocked child frame</title>
<img id="frame-inner-img" data-src="http://${INNER_BLOCKED_HOST}:${port}/frame-inner.gif?phase=PHASE">
<script>
  let sent = false;
  const send = (value) => { if (sent) return; sent = true; parent.postMessage({type: 'blocked-frame-image', value}, '*'); };
  const img = document.getElementById('frame-inner-img');
  img.addEventListener('load', () => send('load'));
  img.addEventListener('error', () => send('error'));
  img.src = img.dataset.src;
  setTimeout(() => send('timeout'), 6000);
</script>`;
}

function childHtml(port) {
  return `<!doctype html><meta charset="utf-8"><title>child frame</title>
<img id="child-img" data-src="http://${MAIN_BLOCKED_HOST}:${port}/child.gif?phase=PHASE">
<script>
  let sent = false;
  const send = (value) => { if (sent) return; sent = true; parent.postMessage({type: 'child-image', value}, '*'); };
  const img = document.getElementById('child-img');
  img.addEventListener('load', () => send('load'));
  img.addEventListener('error', () => send('error'));
  img.src = img.dataset.src;
  setTimeout(() => send('timeout'), 6000);
</script>`;
}

// ---------------------------------------------------------------------------
// Extension build
// ---------------------------------------------------------------------------

async function buildFixture({workDir, origin}) {
  const rulesDir = join(workDir, 'rules');
  const distDir = join(workDir, 'dist');
  const domainsFile = join(workDir, 'domains.txt');
  await mkdir(rulesDir, {recursive: true});
  await mkdir(distDir, {recursive: true});
  await writeFile(
    join(rulesDir, 'pause_site.json'),
    JSON.stringify({
      id: 'pause_site',
      origin,
      jsonRules: [{path: '/feed.json', arrayPath: ['items'], field: 'type', equals: 'ad'}],
      hideSelectors: ['.ad-card'],
    }),
  );
  await writeFile(domainsFile, BLOCKED_HOSTS.join('\n') + '\n');
  const {stdout, stderr} = await exec(
    process.execPath,
    ['build.mjs', '--mode', 'prod', '--rules-dir', rulesDir, '--domains', domainsFile, '--out', distDir],
    {cwd: repoRoot},
  );
  const manifest = JSON.parse(await readFile(join(distDir, 'manifest.json'), 'utf8'));
  if (!manifest.background || !manifest.action) {
    throw new Error('Fixture build is not a dynamic-site build: ' + JSON.stringify(manifest));
  }
  return {distDir: await canonicalPath(distDir), manifest, buildOutput: (stdout + stderr).trim().split('\n').slice(-3)};
}

// ---------------------------------------------------------------------------
// Chrome process control
// ---------------------------------------------------------------------------

async function launchChrome({browser, profileDir, headless, extraArgs = [], logTag = 'chrome'}) {
  const args = [
    ...(headless ? ['--headless=new'] : []),
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-proxy-server',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--host-resolver-rules=MAP * 127.0.0.1',
    '--remote-debugging-port=0',
    '--enable-logging=stderr',
    `--user-data-dir=${profileDir}`,
    '--window-size=1100,800',
    ...extraArgs,
    'about:blank',
  ];
  const proc = spawn(browser, args, {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: !headless});
  let stderr = '';
  const wsUrl = await new Promise((resolveWs, rejectWs) => {
    const timer = setTimeout(() => rejectWs(new Error(`Browser did not expose DevTools in time (${logTag}).\n${stderr}`)), 25000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 400000) stderr = stderr.slice(-200000);
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolveWs(match[1]);
      }
    });
    proc.once('error', (error) => { clearTimeout(timer); rejectWs(error); });
    proc.once('exit', (code) => { clearTimeout(timer); rejectWs(new Error(`Browser exited early (code=${code}, ${logTag}).\n${stderr.slice(-4000)}`)); });
  });
  const cdp = await CdpClient.connect(wsUrl);
  const version = await cdp.send('Browser.getVersion');
  const sid = await attachPageSession(cdp);
  return {
    proc, cdp, sid, version,
    get stderr() { return stderr; },
  };
}

async function attachPageSession(cdp) {
  const {targetInfos} = await cdp.send('Target.getTargets');
  const page = targetInfos.find((target) => target.type === 'page');
  if (!page) throw new Error('No page target available');
  const {sessionId} = await cdp.send('Target.attachToTarget', {targetId: page.targetId, flatten: true});
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  return sessionId;
}

async function shutdownChrome(browser, profileDir) {
  try {
    await browser.cdp.send('Browser.close', {}, undefined, 5000);
  } catch {
    // Fall through to the exit polling below.
  }
  browser.cdp.close();
  const exitPromise = browser.proc.exitCode !== null
    ? Promise.resolve()
    : new Promise((resolveExit) => browser.proc.once('exit', resolveExit));
  const exited = await Promise.race([
    exitPromise.then(() => true),
    delay(10000).then(() => false),
  ]);
  if (!exited) {
    await exec('taskkill', ['/PID', String(browser.proc.pid), '/T', '/F']).catch(() => {});
    await delay(1500);
  }
  // A second Chrome on the same profile would silently join the first one and
  // invalidate the restart, so wait until no Chrome process holds the profile.
  const gone = await waitUntil(async () => (await chromeProcessCount(profileDir)) === 0, 15000, 300);
  if (!gone) throw new Error('Chrome processes still hold the profile after close: ' + profileDir);
}

async function chromeProcessCount(profileDir) {
  const script = [
    "$needle = $env:RESTART_PROFILE;",
    "$n = (Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" -ErrorAction SilentlyContinue |",
    "  Where-Object { $_.CommandLine -and $_.CommandLine.Replace('/','\\').ToLowerInvariant().Contains($needle.Replace('/','\\').ToLowerInvariant()) } |",
    "  Measure-Object).Count; Write-Output $n",
  ].join(' ');
  const {stdout} = await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: {...process.env, RESTART_PROFILE: profileDir},
  });
  return Number(String(stdout).trim()) || 0;
}

// ---------------------------------------------------------------------------
// CDP helpers
// ---------------------------------------------------------------------------

async function evaluate(cdp, sid, expression, {awaitPromise = true, userGesture = false, timeoutMs = 20000} = {}) {
  const result = await cdp.send('Runtime.evaluate', {expression, awaitPromise, returnByValue: true, userGesture}, sid, timeoutMs);
  if (result.exceptionDetails) {
    throw new Error('Evaluation failed: ' + (result.exceptionDetails.exception?.description || result.exceptionDetails.text));
  }
  return result.result.value;
}

async function navigate(cdp, sid, url, timeoutMs = 20000) {
  const loaded = cdp.waitForEvent('Page.loadEventFired', (_params, session) => session === sid, timeoutMs);
  const result = await cdp.send('Page.navigate', {url}, sid);
  if (result.errorText) throw new Error(`Navigation failed (${url}): ${result.errorText}`);
  await loaded;
}

async function listExtensions(cdp, sid) {
  const info = await evaluate(cdp, sid, 'chrome.developerPrivate.getExtensionsInfo()');
  return (info || []).map((extension) => ({
    id: extension.id,
    name: extension.name,
    version: extension.version,
    state: extension.state,
    location: extension.location,
    path: extension.path,
    disableReasons: extension.disableReasons,
  }));
}

async function extensionByPath(cdp, sid, distDir, {navigateFirst = false} = {}) {
  if (navigateFirst) await navigate(cdp, sid, 'chrome://extensions/');
  const wanted = normalizePath(distDir);
  const extensions = await listExtensions(cdp, sid);
  for (const extension of extensions) {
    if (extension.name !== EXTENSION_NAME) continue;
    if (normalizePath(await canonicalPath(extension.path)) === wanted) return extension;
  }
  return null;
}

async function readExtensionState(cdp, sid, extensionId) {
  await navigate(cdp, sid, `chrome-extension://${extensionId}/popup.html`);
  return evaluate(cdp, sid, `(async () => {
    const [dynamicRules, registeredScripts, enabledRulesets] = await Promise.all([
      chrome.declarativeNetRequest.getDynamicRules(),
      chrome.scripting.getRegisteredContentScripts(),
      chrome.declarativeNetRequest.getEnabledRulesets(),
    ]);
    return {
      manifestVersion: chrome.runtime.getManifest().version,
      dynamicRules,
      registeredScripts,
      enabledRulesets,
    };
  })()`);
}

// ---------------------------------------------------------------------------
// Normal install (chrome://extensions -> Load unpacked, native picker)
// ---------------------------------------------------------------------------

async function runPicker(action, {path: folderPath, profileDir, timeoutSec = 25}) {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', pickerScript,
    '-Action', action, '-ProfileDir', profileDir, '-TimeoutSec', String(timeoutSec)];
  if (folderPath) args.push('-Path', folderPath);
  try {
    const {stdout, stderr} = await exec('powershell', args, {timeout: (timeoutSec + 20) * 1000, windowsHide: true});
    return {ok: /DIALOG_INSTALLED/.test(stdout), stdout: stdout.trim(), stderr: stderr.trim(), code: 0};
  } catch (error) {
    return {ok: false, stdout: String(error.stdout || '').trim(), stderr: String(error.stderr || error.message || '').trim(), code: error.code ?? -1};
  }
}

async function installViaChromeUi({cdp, sid, profileDir, distDir}) {
  await navigate(cdp, sid, 'chrome://extensions/');
  await evaluate(cdp, sid, 'chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true})');
  const attempts = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    await runPicker('cancel', {profileDir, timeoutSec: 2}).catch(() => {});
    // Trigger the native picker without awaiting its promise (the dialog blocks it).
    evaluate(cdp, sid, 'chrome.developerPrivate.loadUnpacked({failQuietly:true}).catch(() => null)',
      {awaitPromise: false, userGesture: true, timeoutMs: 2000}).catch(() => {});
    const picker = await runPicker('install', {path: distDir, profileDir, timeoutSec: 25});
    const extension = picker.ok
      ? await waitUntil(() => extensionByPath(cdp, sid, distDir), 20000, 250)
      : null;
    attempts.push({attempt, picker: {ok: picker.ok, code: picker.code, stdout: picker.stdout, stderr: picker.stderr}, installed: Boolean(extension)});
    if (extension) return {extension, attempts};
    await runPicker('cancel', {profileDir, timeoutSec: 3}).catch(() => {});
    await delay(500);
  }
  throw new Error('Chrome UI install failed. Attempts: ' + JSON.stringify(attempts, null, 2));
}

// ---------------------------------------------------------------------------
// Pause through the shipped popup
//
// Chrome has no automatable toolbar click, so the popup page is opened directly
// and only chrome.tabs.query (the active-tab lookup) is supplied by the harness.
// Every pause decision below still runs the shipped popup.js + pause-sync.js.
// ---------------------------------------------------------------------------

async function pauseViaShippedPopup({cdp, sid, extensionId, siteUrl}) {
  const origin = new URL(siteUrl).origin;
  const urlFilter = '|' + origin + '/';
  await navigate(cdp, sid, siteUrl);
  const {identifier} = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `if (location.protocol === 'chrome-extension:') { chrome.tabs.query = async () => [{url: ${JSON.stringify(siteUrl)}}]; }`,
  }, sid);
  try {
    await navigate(cdp, sid, `chrome-extension://${extensionId}/popup.html`);
    const ready = await waitUntil(
      () => evaluate(cdp, sid, "Boolean(document.querySelector('#toggle')) && !document.querySelector('#toggle').hidden"),
      10000,
    );
    if (!ready) throw new Error('Popup did not become interactive: ' + await evaluate(cdp, sid, 'document.body.innerText'));

    const ruleCountExpression = `chrome.declarativeNetRequest.getDynamicRules().then((rules) => rules.filter((rule) => rule.priority === 100 && rule.action && rule.action.type === 'allowAllRequests' && rule.condition && rule.condition.urlFilter === ${JSON.stringify(urlFilter)}).length)`;
    const before = await evaluate(cdp, sid, ruleCountExpression);
    if (before !== 0) throw new Error('Site was already paused before the popup action');
    const beforeText = await evaluate(cdp, sid, "document.querySelector('#toggle').textContent");

    await evaluate(cdp, sid, "document.querySelector('#toggle').click()");
    const added = await waitUntil(async () => (await evaluate(cdp, sid, ruleCountExpression)) === 1, 8000, 150);
    if (!added) {
      throw new Error('Popup did not create the pause rule. status=' + await evaluate(cdp, sid, "document.querySelector('#status').textContent"));
    }
    const status = await evaluate(cdp, sid, "document.querySelector('#status').textContent");
    return {urlFilter, beforeText, status, pausedAt: new Date().toISOString()};
  } finally {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {identifier}, sid).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Observation
// ---------------------------------------------------------------------------

async function observeSite({cdp, sid, siteUrl, server, phase}) {
  server.reset();
  const url = `${siteUrl}?phase=${encodeURIComponent(phase)}&seq=${Date.now()}`;
  await navigate(cdp, sid, url);
  const observed = await waitUntil(
    () => evaluate(cdp, sid, 'window.__observed && window.__observed.settled ? window.__observed : null'),
    12000,
    100,
  );
  // Give the loopback server a beat to account for the last in-flight request.
  await delay(300);
  return {url, observed: observed || null, hits: server.snapshot()};
}

// ---------------------------------------------------------------------------
// Expectations
// ---------------------------------------------------------------------------

const EXPECTED = {
  // Filtering active (site not paused): the blocked hosts are unreachable from
  // every frame and the site's JSON/CSS cleaners run.
  active: {
    main: 'error',
    child: 'error',
    blockedFrame: 'absent',
    mainGif: 0,
    childGif: 0,
    blockedFrameDoc: 0,
    blockedFrameInnerGif: 0,
    feed: ['post'],
    adDisplayHidden: true,
  },
  // Paused: every request in the paused site's frame tree is released,
  // including a sub-frame document hosted on a blocked domain and that
  // document's third-party image.
  paused: {
    main: 'load',
    child: 'load',
    blockedFrame: 'load',
    mainGif: 1,
    childGif: 1,
    blockedFrameDoc: 1,
    blockedFrameInnerGif: 1,
    feed: ['post', 'ad'],
    adDisplayHidden: false,
  },
};

function checkObservation(observation, expected, label) {
  const observed = observation.observed || {};
  const checks = [];
  const add = (name, actual, expectedValue, pass, detail = '') =>
    checks.push({name, label, actual, expected: expectedValue, pass, detail});
  add(`${label}.main-frame.document`, observation.hits.mainDoc, 1,
    observation.hits.mainDoc === 1, 'server hits for the paused origin document');
  add(`${label}.main-frame.image`, {page: observed.main, hits: observation.hits.mainGif},
    {page: expected.main, hits: expected.mainGif},
    observed.main === expected.main && observation.hits.mainGif === expected.mainGif,
    `page=${observed.main}, hits=${observation.hits.mainGif}`);
  add(`${label}.sub-frame.document`, observation.hits.childDoc, 1,
    observation.hits.childDoc === 1, 'server hits for the child frame document');
  add(`${label}.sub-frame.image`, {page: observed.child, hits: observation.hits.childGif},
    {page: expected.child, hits: expected.childGif},
    observed.child === expected.child && observation.hits.childGif === expected.childGif,
    `page=${observed.child}, hits=${observation.hits.childGif}`);
  add(`${label}.blocked-subframe.document`, observation.hits.blockedFrameDoc, expected.blockedFrameDoc,
    observation.hits.blockedFrameDoc === expected.blockedFrameDoc,
    'server hits for the iframe whose own document is on a blocked domain');
  add(`${label}.blocked-subframe.inner-image`, {page: observed.blockedFrame, hits: observation.hits.blockedFrameInnerGif},
    {page: expected.blockedFrame, hits: expected.blockedFrameInnerGif},
    observed.blockedFrame === expected.blockedFrame
      && observation.hits.blockedFrameInnerGif === expected.blockedFrameInnerGif,
    `page=${observed.blockedFrame}, hits=${observation.hits.blockedFrameInnerGif}`);
  add(`${label}.json-cleaner`, observed.feed, expected.feed,
    JSON.stringify(observed.feed) === JSON.stringify(expected.feed),
    `feed=${JSON.stringify(observed.feed)}`);
  add(`${label}.css-cleaner`, observed.displays, expected.adDisplayHidden ? 'none' : 'not-none',
    (observed.displays === 'none') === expected.adDisplayHidden,
    `ad display=${observed.displays}`);
  return checks;
}

function checkPausedState({info, state, expectedOrigin, preInfo}) {
  const checks = [];
  const origin = expectedOrigin;
  const urlFilter = '|' + origin + '/';
  const excludeMatch = excludeMatchForOrigin(origin);
  const pauseRules = (state?.dynamicRules || []).filter((rule) => rule.priority === 100
    && rule.action?.type === 'allowAllRequests'
    && rule.condition?.urlFilter === urlFilter);
  const scripts = state?.registeredScripts || [];
  const script = (id) => scripts.find((entry) => entry.id === id);

  checks.push({
    name: 'extension.loaded',
    actual: info ? {id: info.id, version: info.version, state: info.state, location: info.location, path: info.path} : null,
    expected: {name: EXTENSION_NAME, state: 'ENABLED', location: 'UNPACKED', id: preInfo?.id, version: preInfo?.version, path: preInfo?.path},
    pass: Boolean(info && info.state === 'ENABLED' && info.location === 'UNPACKED'
      && info.id === preInfo?.id && info.version === preInfo?.version
      && normalizePath(info.path) === normalizePath(preInfo?.path)),
  });
  checks.push({
    name: 'dnr.pause-rule',
    actual: pauseRules,
    expected: {priority: 100, action: 'allowAllRequests', urlFilter, resourceTypes: ['main_frame']},
    pass: pauseRules.length === 1
      && JSON.stringify(pauseRules[0].condition.resourceTypes) === JSON.stringify(['main_frame']),
  });
  const js = script('pause_site:js');
  const css = script('pause_site:css');
  const scriptOk = (entry) => Boolean(entry
    && JSON.stringify(entry.matches) === JSON.stringify([origin + '/*'])
    && JSON.stringify(entry.excludeMatches) === JSON.stringify([excludeMatch])
    && entry.allFrames === true
    && entry.persistAcrossSessions === true);
  checks.push({
    name: 'scripting.exclude-matches',
    actual: {js, css},
    expected: {ids: ['pause_site:js', 'pause_site:css'], matches: [origin + '/*'], excludeMatches: [excludeMatch]},
    pass: scriptOk(js) && scriptOk(css),
  });
  return checks;
}

// ---------------------------------------------------------------------------
// Group runner
// ---------------------------------------------------------------------------

async function runGroup({group, opts, server, distDir, workDir, origin, siteUrl}) {
  const profileDirRaw = join(workDir, `profile-${group}`);
  await mkdir(profileDirRaw);
  const profileDir = await canonicalPath(profileDirRaw);
  const record = {group, profileDir, distDir, startedAt: new Date().toISOString(), phases: {}};
  const headed = group === 'normal';

  let browser = await launchChrome({
    browser: opts.browser,
    profileDir,
    headless: !headed,
    logTag: group,
    extraArgs: group === 'cdp' ? ['--enable-unsafe-extension-debugging'] : [],
  });
  record.browserVersion = browser.version;

  try {
    // --- install ---
    let extension;
    if (group === 'normal') {
      const installed = await installViaChromeUi({cdp: browser.cdp, sid: browser.sid, profileDir, distDir});
      extension = installed.extension;
      record.phases.install = {method: 'chrome://extensions Load unpacked (native picker)', attempts: installed.attempts, extension};
    } else {
      const loaded = await browser.cdp.send('Extensions.loadUnpacked', {path: distDir});
      record.phases.cdpLoad = {response: loaded};
      await navigate(browser.cdp, browser.sid, 'chrome://extensions/');
      extension = await waitUntil(() => extensionByPath(browser.cdp, browser.sid, distDir), 20000, 250);
      if (!extension) throw new Error('CDP loadUnpacked did not produce an extension entry');
      record.phases.install = {method: 'CDP Extensions.loadUnpacked', extension};
    }
    record.extensionId = extension.id;

    record.phases.installState = await waitUntil(async () => {
      const state = await readExtensionState(browser.cdp, browser.sid, extension.id);
      const ids = state.registeredScripts.map((script) => script.id);
      return ids.includes('pause_site:js') && ids.includes('pause_site:css') ? state : null;
    }, 12000, 500);
    if (!record.phases.installState) {
      throw new Error('Site content scripts were not registered after install');
    }

    // --- filtering baseline (site not paused) ---
    record.phases.active = await observeSite({cdp: browser.cdp, sid: browser.sid, siteUrl, server, phase: `active-${group}`});

    // --- pause through the shipped popup, then verify live behavior ---
    record.phases.pause = await pauseViaShippedPopup({
      cdp: browser.cdp, sid: browser.sid, extensionId: extension.id, siteUrl,
    });
    record.phases.preRestartState = await readExtensionState(browser.cdp, browser.sid, extension.id);
    record.phases.preRestartObservation = await observeSite({
      cdp: browser.cdp, sid: browser.sid, siteUrl, server, phase: `paused-pre-restart-${group}`,
    });
    record.phases.preRestartInfo = await extensionByPath(browser.cdp, browser.sid, distDir, {navigateFirst: true});

    // --- full quit + flagless relaunch of the same profile and extension path ---
    await shutdownChrome(browser, profileDir);
    record.phases.closedAt = new Date().toISOString();
    browser = await launchChrome({browser: opts.browser, profileDir, headless: !headed, logTag: `${group}-restart`});
    record.restartBrowserVersion = browser.version;

    record.phases.postRestartInfo = await extensionByPath(browser.cdp, browser.sid, distDir, {navigateFirst: true});
    record.phases.postRestartState = record.phases.postRestartInfo
      ? await readExtensionState(browser.cdp, browser.sid, record.phases.postRestartInfo.id)
      : null;
    // The background service worker re-runs syncSiteScripts on runtime.onStartup;
    // sample again after that startup sync has had time to settle.
    await delay(1500);
    record.phases.postRestartStateSettled = record.phases.postRestartInfo
      ? await readExtensionState(browser.cdp, browser.sid, record.phases.postRestartInfo.id)
      : null;
    record.phases.startupSyncChangedState = JSON.stringify(record.phases.postRestartState?.registeredScripts)
      !== JSON.stringify(record.phases.postRestartStateSettled?.registeredScripts);
    record.phases.postRestartObservation = await observeSite({
      cdp: browser.cdp, sid: browser.sid, siteUrl, server, phase: `paused-post-restart-${group}`,
    });
  } finally {
    await shutdownChrome(browser, profileDir).catch(() => {});
  }

  // --- verdicts ---
  const activeChecks = checkObservation(record.phases.active, EXPECTED.active, `active-${group}`);
  const preChecks = checkObservation(record.phases.preRestartObservation, EXPECTED.paused, `paused-pre-${group}`);
  const postStateChecks = checkPausedState({
    info: record.phases.postRestartInfo,
    state: record.phases.postRestartStateSettled ?? record.phases.postRestartState,
    expectedOrigin: origin,
    preInfo: record.phases.preRestartInfo,
  });
  const postObsChecks = checkObservation(record.phases.postRestartObservation, EXPECTED.paused, `paused-post-${group}`);
  record.checks = {active: activeChecks, preRestart: preChecks, postRestartState: postStateChecks, postRestartObservation: postObsChecks};
  record.controlPassed = activeChecks.every((check) => check.pass);
  record.preRestartPassed = preChecks.every((check) => check.pass);
  const orderedAllChecks = [...activeChecks, ...preChecks, ...postStateChecks, ...postObsChecks];
  record.firstDivergence = orderedAllChecks.find((check) => !check.pass) || null;
  record.postRestartPassed = [...postStateChecks, ...postObsChecks].every((check) => check.pass);
  if (group === 'cdp' && record.phases.postRestartInfo === null) {
    // CDP Extensions.loadUnpacked installs the extension for this browser
    // session only; Chrome drops the unpacked extension and its state at a
    // clean shutdown. The paused site then looks unfiltered only because no
    // extension is loaded at all, not because the pause state was restored.
    record.verdict = 'extension-not-persisted (CDP-installed unpacked extension is ephemeral)';
  } else {
    record.verdict = record.postRestartPassed && record.preRestartPassed && record.controlPassed ? 'pass' : 'fail';
  }
  return record;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const opts = parseArgs(process.argv.slice(2));
const runStamp = new Date().toISOString().replaceAll(':', '-').replace(/\..+$/, '');
const workDir = join(opts.workDir, `run-${runStamp}`);
await mkdir(opts.workDir, {recursive: true});
await mkdir(workDir);

const server = createFixtureServer();
await server.listen();
const origin = `http://pause.test:${server.port}`;
const siteUrl = origin + '/';
const fixture = await buildFixture({workDir, origin});

let gitHead = null;
let gitStatus = null;
try {
  gitHead = (await exec('git', ['rev-parse', 'HEAD'], {cwd: repoRoot})).stdout.trim();
  gitStatus = (await exec('git', ['status', '--porcelain'], {cwd: repoRoot})).stdout.trim();
} catch {
  // Optional metadata only.
}

const evidence = {
  tool: 'tests/pause/restart-persistence.mjs',
  startedAt: new Date().toISOString(),
  options: opts,
  repo: {root: repoRoot, head: gitHead, dirty: Boolean(gitStatus)},
  platform: {os: os.platform(), release: os.release(), node: process.version},
  fixture: {
    origin,
    blockedHosts: BLOCKED_HOSTS,
    distDir: fixture.distDir,
    buildOutput: fixture.buildOutput,
    siteUrl,
  },
  groups: {},
};

let failed = false;
for (const group of opts.groups) {
  if (!opts.jsonOnly) console.log(`\n=== group: ${group} ===`);
  const record = await runGroup({group, opts, server, distDir: fixture.distDir, workDir, origin, siteUrl});
  evidence.groups[group] = record;
  if (!opts.jsonOnly) printGroupRecord(record);
}

await server.close();
const groupVerdicts = Object.fromEntries(Object.entries(evidence.groups).map(([name, record]) => [name, record.verdict]));
failed = Object.values(groupVerdicts).includes('fail');
const evidencePath = join(workDir, 'evidence.json');
await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
if (!opts.jsonOnly) {
  console.log(`\nGROUP VERDICTS: ${JSON.stringify(groupVerdicts)}`);
  console.log(`Evidence: ${evidencePath}`);
  console.log(failed
    ? 'RESULT: FAIL (paused state is not fully restored after restart)'
    : Object.values(groupVerdicts).some((verdict) => String(verdict).startsWith('extension-not-persisted'))
      ? 'RESULT: PASS on the normal-install path (CDP group recorded as extension-not-persisted, not a product pass)'
      : 'RESULT: PASS');
}
if (!opts.keep) {
  for (const group of opts.groups) {
    await rm(join(workDir, `profile-${group}`), {recursive: true, force: true, maxRetries: 5, retryDelay: 300}).catch(() => {});
  }
}
if (opts.jsonOnly) console.log(JSON.stringify(evidence, null, 2));
process.exit(failed ? 1 : 0);

function printGroupRecord(record) {
  const phase = (name) => record.phases[name];
  const table = (checks) => checks.map((check) => `${check.pass ? 'PASS' : 'FAIL'}  ${check.name}  actual=${JSON.stringify(check.actual)}  expected=${JSON.stringify(check.expected)}${check.detail ? '  (' + check.detail + ')' : ''}`).join('\n');
  console.log(`verdict: ${record.verdict}`);
  console.log(`install: ${JSON.stringify(record.phases.install.extension)}`);
  console.log(`installState scripts: ${JSON.stringify((phase('installState')?.registeredScripts || []).map((script) => ({id: script.id, matches: script.matches, excludeMatches: script.excludeMatches})))}`);
  console.log(`active observation: hits=${JSON.stringify(phase('active').hits)} observed=${JSON.stringify(phase('active').observed)}`);
  console.log(`pause: ${JSON.stringify(phase('pause'))}`);
  console.log(`pre-restart observation: hits=${JSON.stringify(phase('preRestartObservation').hits)} observed=${JSON.stringify(phase('preRestartObservation').observed)}`);
  console.log(`pre-restart dynamicRules: ${JSON.stringify(phase('preRestartState')?.dynamicRules || null)}`);
  console.log(`pre-restart registeredScripts: ${JSON.stringify((phase('preRestartState')?.registeredScripts || []).map((script) => ({id: script.id, matches: script.matches, excludeMatches: script.excludeMatches})))}`);
  console.log(`post-restart extension: ${JSON.stringify(phase('postRestartInfo'))}`);
  console.log(`post-restart dynamicRules (immediate): ${JSON.stringify(phase('postRestartState')?.dynamicRules || null)}`);
  console.log(`post-restart dynamicRules (settled): ${JSON.stringify(phase('postRestartStateSettled')?.dynamicRules || null)}`);
  console.log(`post-restart registeredScripts (settled): ${JSON.stringify((phase('postRestartStateSettled')?.registeredScripts || []).map((script) => ({id: script.id, matches: script.matches, excludeMatches: script.excludeMatches})))}`);
  console.log(`startupSyncChangedState: ${phase('startupSyncChangedState')}`);
  console.log(`post-restart observation: hits=${JSON.stringify(phase('postRestartObservation').hits)} observed=${JSON.stringify(phase('postRestartObservation').observed)}`);
  console.log('checks (pre-restart paused):\n' + table(record.checks.preRestart));
  console.log('checks (post-restart):\n' + table([...record.checks.postRestartState, ...record.checks.postRestartObservation]));
  if (record.firstDivergence) {
    console.log(`FIRST DIVERGENCE: ${record.firstDivergence.name} actual=${JSON.stringify(record.firstDivergence.actual)}`);
  } else {
    console.log('FIRST DIVERGENCE: none');
  }
}
