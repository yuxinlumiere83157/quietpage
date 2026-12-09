import assert from 'node:assert/strict';
import {copyFile, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {once} from 'node:events';
import {attachPageSession, closeBrowserCleanly, inspectDist, launchBrowser, navigateAndAwaitDone} from './benchmark.mjs';
import {ALLOWED_HOST, BLOCKED_HOSTS, PAGE_HOST, buildInterleavedSchedule, median, summarizeMetric} from './lib.mjs';

const args = process.argv.slice(2);
if (args.length !== 4) throw new Error('Usage: node block-benefit.mjs DIST CANDIDATE.zip BROWSER.exe OUTPUT.json');
const [dist, zip, browserBinary, output] = args.map(arg => resolve(arg));
const artifact = await inspectDist(dist, {candidateZip: zip});
const loads = ['control', 'light', 'bulk', 'heavy'];
const adCount = {control: 0, light: 1, bulk: 4, heavy: 4};
// Model local script evaluation and allocation with fixed work, independent of wall time.
const heavy = `(() => {
  let state = 1729;
  const prices = Array.from({length: 40000}, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % 100000;
  });
  prices.sort((a, b) => a - b);
  window.adChecksum += prices[20000];
  window.adRuns++;
})();`;
const scripts = {
  light: Buffer.from('window.adRuns++;'.padEnd(4096)),
  bulk: Buffer.from('window.adRuns++;'.padEnd(65536)),
  heavy: Buffer.from(heavy.padEnd(65536)),
};
const content = Buffer.from('{"article":"Ordinary article"}');
let counts;
let port;
function html(navId, load) {
  return `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><main></main>
  <script>
  (async () => {
    const navId = ${JSON.stringify(navId)};
    window.adRuns = 0; window.adChecksum = 0;
    const loaded = new Promise(resolve => addEventListener('load', resolve, {once:true}));
    await new Promise(resolve => {
      window.startWork = resolve;
      __perfDone(JSON.stringify({navId:navId + '-prepared'}));
    });
    const start = performance.now();
    const articles = Promise.all(Array.from({length:60}, async (_, i) => {
      const r = await fetch('http://${ALLOWED_HOST}:${port}/article?i=' + i);
      if (!r.ok) throw Error('Missing article');
      return (await r.json()).article;
    })).then(titles => {
      document.querySelector('main').textContent = titles.join(' | ');
      return performance.now() - start;
    });
    const ads = Array.from({length:${adCount[load]}}, (_, i) => new Promise(resolve => {
      const s = document.createElement('script');
      s.async = true;
      s.onload = () => resolve(true); s.onerror = () => resolve(false);
      s.src = 'http://' + ${JSON.stringify(BLOCKED_HOSTS)}[i] + ':${port}/ad/${load}?i=' + i;
      document.head.append(s);
    }));
    const [contentMs, outcomes] = await Promise.all([articles, Promise.all(ads), loaded]);
    __perfDone(JSON.stringify({navId, contentMs, settledMs:performance.now() - start, outcomes,
      adRuns, adChecksum, articles:document.querySelector('main').textContent.split(' | ').length}));
  })();
  </script>`;
}
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const host = req.headers.host.split(':')[0];
  let body;
  let type;
  if (host === PAGE_HOST && url.pathname === '/' && loads.includes(url.searchParams.get('load'))) {
    body = Buffer.from(html(url.searchParams.get('nav'), url.searchParams.get('load')));
    type = 'text/html'; counts.docs++;
  } else if (host === ALLOWED_HOST && url.pathname === '/article') {
    body = content; type = 'application/json'; counts.articles++;
  } else if (BLOCKED_HOSTS.includes(host) && url.pathname.startsWith('/ad/') &&
             Object.hasOwn(scripts, url.pathname.slice(4))) {
    body = scripts[url.pathname.slice(4)]; type = 'application/javascript'; counts.ads++;
    counts.adBytes += body.length;
  } else {
    res.writeHead(404); res.end(); return;
  }
  counts.bodyBytes += body.length;
  res.writeHead(200, {'Content-Type':type, 'Content-Length':body.length, 'Cache-Control':'no-store',
    'Access-Control-Allow-Origin':'*'});
  res.end(body);
});
async function metrics(cdp, session) {
  const {metrics} = await cdp.send('Performance.getMetrics', {}, session);
  return Object.fromEntries(metrics.map(m => [m.name, m.value]));
}
async function measure(cdp, session, id, load, enabled) {
  counts = {docs:0, articles:0, ads:0, adBytes:0, bodyBytes:0};
  await navigateAndAwaitDone(cdp, session,
    `http://${PAGE_HOST}:${port}/?load=${load}&nav=${id}`, id + '-prepared');
  const before = await metrics(cdp, session);
  const done = cdp.waitForEvent('Runtime.bindingCalled', (event, sid) =>
    sid === session && event.name === '__perfDone' && JSON.parse(event.payload).navId === id);
  await cdp.send('Runtime.evaluate', {expression:'window.startWork()'}, session);
  const result = JSON.parse((await done).params.payload);
  const after = await metrics(cdp, session);
  const expected = enabled ? 0 : adCount[load];
  assert.equal(counts.docs, 1);
  assert.equal(counts.articles, 60);
  assert.equal(result.articles, 60);
  assert.equal(counts.ads, expected);
  assert.equal(result.adRuns, expected);
  assert.deepEqual(result.outcomes, Array(adCount[load]).fill(!enabled));
  assert.equal(counts.adBytes, expected * (scripts[load]?.length ?? 0));
  if (load === 'heavy' && expected) assert.ok(result.adChecksum > 0);
  const taskMs = (after.TaskDuration - before.TaskDuration) * 1000;
  const scriptMs = (after.ScriptDuration - before.ScriptDuration) * 1000;
  assert.ok(taskMs >= 0 && scriptMs >= 0, 'Invalid same-document CDP delta');
  return {load, ...result, ...counts, taskMs, scriptMs};
}
const runs = [];
server.listen(0, '127.0.0.1');
await once(server, 'listening');
port = server.address().port;
const report = {artifactSha256:artifact.deterministicZipSha256, browserBinary, runs};
try {
  for (const {round, slot, group} of buildInterleavedSchedule(8)) {
    const profileDir = await mkdtemp(join(tmpdir(), 'quietpage-benefit-'));
    const enabled = group === 'extension';
    let browser;
    try {
      const distDir = join(profileDir, 'extension');
      if (enabled) {
        await mkdir(distDir);
        for (const f of artifact.files) await copyFile(join(dist, f.path), join(distDir, f.path));
      }
      browser = await launchBrowser({browserBinary, distDir, loadExtension:enabled, profileDir});
      const {cdp} = browser;
      report.browser = (await cdp.send('Browser.getVersion')).product;
      const session = await attachPageSession(cdp);
      await cdp.send('Performance.enable', {}, session);
      await measure(cdp, session, 'warmup-' + round, 'light', enabled);
      const samples = [];
      for (let repeat = 0; repeat < 3; repeat++) {
        for (let i = 0; i < loads.length; i++) {
          const load = loads[(round + repeat + i) % loads.length];
          samples.push(await measure(cdp, session, [round, repeat, load].join('-'), load, enabled));
        }
      }
      const loadEvent = cdp.waitForEvent('Page.loadEventFired', (_, sid) => sid === session);
      await cdp.send('Page.navigate', {url:'chrome://extensions/'}, session);
      await loadEvent;
      const info = await cdp.send('Runtime.evaluate', {
        expression: 'chrome.developerPrivate.getExtensionsInfo().then(xs => xs.filter(x => x.name === ' +
          JSON.stringify(artifact.manifestName) + ').map(x => ({version:x.version,state:x.state})))',
        awaitPromise:true, returnByValue:true,
      }, session);
      const extensions = info.result.value;
      assert.deepEqual(extensions, enabled ? [{version:artifact.manifestVersion, state:'ENABLED'}] : []);
      runs.push({round, slot, group, extensions, samples});
      await writeFile(output, JSON.stringify(report, null, 2));
      console.log(report.browser, round, group, samples.length, 'navigations verified');
    } finally {
      try { if (browser) await closeBrowserCleanly(browser.proc, browser.cdp); }
      finally { await rm(profileDir, {recursive:true, force:true, maxRetries:5, retryDelay:250}); }
    }
  }
  report.deltas = {};
  for (const load of loads) {
    report.deltas[load] = {};
    for (const field of ['contentMs', 'settledMs', 'taskMs', 'scriptMs', 'adBytes', 'bodyBytes']) {
      const deltas = [];
      for (let round = 1; round <= 8; round++) {
        const values = runs.filter(r => r.round === round).map(r =>
          [r.group, median(r.samples.filter(s => s.load === load).map(s => s[field]))]);
        const {extension, baseline} = Object.fromEntries(values);
        deltas.push(extension - baseline);
      }
      report.deltas[load][field] = summarizeMetric(deltas);
    }
  }
  await writeFile(output, JSON.stringify(report, null, 2));
} finally {
  server.close();
}
