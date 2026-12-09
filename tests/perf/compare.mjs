// Compares two builds of the extension on the same offline pages, on any desktop platform.
//
// Each round launches the browser once per build with a fresh profile, in alternating order
// (AB, BA, ...), and measures:
// - cold start: from starting the browser to the load event of the first page;
// - warm navigation: load event of further navigations in the same browser, after a settle
//   time that lets a freshly installed extension finish its setup (content script registration);
// - long page scroll: 240 scroll steps, one per animation frame, through a long page that
//   appends more items while it is scrolled; the total time and the 95th percentile of the
//   frame intervals.
// The pages carry ids and class names of the kind element hiding lists target as well as many
// unique class names, so that element hiding has real work to do.
//
// Usage: node tests/perf/compare.mjs --a <dist> --b <dist> [--rounds 8] [--warm-navs 5]
//          [--settle-ms 3000] [--browser <path>] [--out <file.json>]
// Prints a summary with the medians per build and the change from A to B; --out writes all
// samples as JSON.
import {realpathSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {attachPageSession, closeBrowserCleanly, launchBrowser} from './benchmark.mjs';
import {DEFAULT_BROWSER, median, quantile, round2} from './lib.mjs';

/** Class names and ids that the pinned EasyList hides generically. */
const AD_CLASSES = ['ad-table', 'sponsor-block', 'plugin-ad', 'ads-bottom-block', 'google-ads-right', 'wall-ads-left'];
const AD_IDS = ['topadvert', 'above-comments-ad'];

/** One feed item; every 25th is an ad slot. */
export function item(i) {
  if (i % 25 === 12) {
    const id = i % 50 === 12 ? ` id="${AD_IDS[(i / 50 | 0) % AD_IDS.length]}-${i}"` : '';
    return `<div class="${AD_CLASSES[i % AD_CLASSES.length]} slot"${id}>Advertisement ${i}</div>`;
  }
  return `<article class="card c-${i % 500} topic-${i % 37} item-${i}"><h2 class="title">Item ${i}</h2>` +
    `<p class="summary text-${i % 11}">Lorem ipsum dolor sit amet, item ${i}, consectetur adipiscing elit.</p>` +
    `<a class="more" href="#i${i}">Read more</a></article>`;
}

export function page(count, {scrollTest = false} = {}) {
  const items = Array.from({length: count}, (_, i) => item(i)).join('\n');
  const script = scrollTest ? `<script>
  let next = ${count};
  window.scrollTest = async () => {
    const steps = 240;
    const intervals = [];
    const start = performance.now();
    let last = start;
    for (let i = 0; i < steps; i++) {
      if (i % 40 === 39) {
        const more = [];
        for (let k = 0; k < 200; k++) more.push(window.makeItem(next++));
        document.querySelector('main').insertAdjacentHTML('beforeend', more.join(''));
      }
      scrollBy(0, Math.ceil(document.scrollingElement.scrollHeight / steps));
      await new Promise(r => requestAnimationFrame(r));
      const now = performance.now();
      intervals.push(now - last);
      last = now;
    }
    return {total: performance.now() - start, intervals};
  };
  window.makeItem = ${item.toString().replace('function item', 'function')};
  const AD_CLASSES = ${JSON.stringify(AD_CLASSES)};
  const AD_IDS = ${JSON.stringify(AD_IDS)};
</script>` : '';
  return `<!doctype html><meta charset="utf-8"><title>perf</title>
<style>article,.slot{display:block;margin:8px;padding:8px;border:1px solid #ccc;min-height:60px}</style>
<main>${items}</main>${script}`;
}

function startServer() {
  const feed = page(300);
  const long = page(2000, {scrollTest: true});
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const {pathname} = new URL(req.url, 'http://localhost');
    if (pathname !== '/' && pathname !== '/long') {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end(pathname === '/long' ? long : feed);
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({
    url: path => `http://perf-page.localhost:${server.address().port}${path}`,
    close: () => new Promise(done => { server.close(done); server.closeAllConnections(); }),
  })));
}

async function navigate(cdp, sid, url) {
  const loaded = cdp.waitForEvent('Page.loadEventFired', (_, id) => id === sid);
  const t0 = performance.now();
  await cdp.send('Page.navigate', {url}, sid);
  await loaded;
  return performance.now() - t0;
}

async function measureLaunch({browserBinary, distDir, server, warmNavs, settleMs}) {
  const profileDir = await mkdtemp(join(os.tmpdir(), 'quietpage-compare-'));
  const browser = await launchBrowser({browserBinary, distDir, loadExtension: true, profileDir});
  try {
    const {cdp, tSpawn} = browser;
    const sid = await attachPageSession(cdp);
    await navigate(cdp, sid, server.url('/?n=cold'));
    const cold = performance.now() - tSpawn;
    await delay(settleMs);
    const warm = [];
    for (let i = 0; i < warmNavs; i++) warm.push(await navigate(cdp, sid, server.url(`/?n=warm${i}`)));
    await navigate(cdp, sid, server.url('/long'));
    const {result, exceptionDetails} = await cdp.send('Runtime.evaluate',
      {expression: 'scrollTest()', awaitPromise: true, returnByValue: true}, sid, 60000);
    if (exceptionDetails) throw new Error('scroll test failed: ' + JSON.stringify(exceptionDetails));
    const intervals = [...result.value.intervals].sort((a, b) => a - b);
    const hidden = (await cdp.send('Runtime.evaluate', {
      expression: "[...document.querySelectorAll('.slot')].filter(e => getComputedStyle(e).display === 'none').length",
      returnByValue: true,
    }, sid)).result.value;
    return {cold, warm: median(warm), scrollTotal: result.value.total, scrollP95: quantile(intervals, 0.95), hiddenSlots: hidden};
  } finally {
    await closeBrowserCleanly(browser.proc, browser.cdp);
    await rm(profileDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
  }
}

const METRICS = [
  ['cold', 'Cold start (ms)'],
  ['warm', 'Warm navigation (ms)'],
  ['scrollTotal', 'Long page scroll, total (ms)'],
  ['scrollP95', 'Long page scroll, p95 frame (ms)'],
];

export function summarize(samples) {
  const rows = [];
  for (const [key, label] of METRICS) {
    const a = median(samples.A.map(s => s[key]));
    const b = median(samples.B.map(s => s[key]));
    rows.push({key, label, a: round2(a), b: round2(b), changePercent: round2(((b - a) / a) * 100)});
  }
  return rows;
}

async function main() {
  const {values} = parseArgs({options: {
    a: {type: 'string'}, b: {type: 'string'}, rounds: {type: 'string', default: '8'},
    'warm-navs': {type: 'string', default: '5'}, 'settle-ms': {type: 'string', default: '3000'},
    browser: {type: 'string'}, out: {type: 'string'},
  }});
  if (!values.a || !values.b) throw new Error('Usage: node tests/perf/compare.mjs --a <dist> --b <dist>');
  const builds = {A: resolve(values.a), B: resolve(values.b)};
  const versions = {};
  for (const [name, dir] of Object.entries(builds)) {
    versions[name] = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')).version;
  }
  const browserBinary = values.browser ?? process.env.TEST_BROWSER ?? DEFAULT_BROWSER;
  const rounds = Number(values.rounds);
  const warmNavs = Number(values['warm-navs']);
  const settleMs = Number(values['settle-ms']);
  const server = await startServer();
  const samples = {A: [], B: []};
  try {
    for (let round = 0; round < rounds; round++) {
      for (const name of round % 2 === 0 ? ['A', 'B'] : ['B', 'A']) {
        const sample = await measureLaunch({browserBinary, distDir: builds[name], server, warmNavs, settleMs});
        samples[name].push(sample);
        console.log(`round ${round + 1} ${name} (${versions[name]}):`, JSON.stringify(sample, (k, v) => typeof v === 'number' ? round2(v) : v));
      }
    }
  } finally {
    await server.close();
  }
  const rows = summarize(samples);
  console.log(`\nA = ${versions.A}, B = ${versions.B}; ${rounds} launches each, ${warmNavs} warm navigations per launch; medians`);
  console.log('| Metric | A | B | Change |\n|---|---|---|---|');
  for (const row of rows) console.log(`| ${row.label} | ${row.a} | ${row.b} | ${row.changePercent > 0 ? '+' : ''}${row.changePercent}% |`);
  console.log(`Ad slots hidden on the long page: A ${median(samples.A.map(s => s.hiddenSlots))}, B ${median(samples.B.map(s => s.hiddenSlots))}`);
  if (values.out) {
    await writeFile(values.out, JSON.stringify({versions, browser: browserBinary, platform: `${os.platform()} ${os.arch()}`,
      rounds, warmNavs, samples, summary: rows}, null, 2) + '\n');
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
