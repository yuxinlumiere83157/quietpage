import {spawn} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

import {attachPageSession, closeBrowserCleanly} from '../perf/benchmark.mjs';
import {CdpClient} from '../perf/cdp.mjs';
import {DEFAULT_BROWSER, DEFAULT_DIST_DIR} from '../perf/lib.mjs';
import {inspectShortcutCounts, INSPECT_FEED_EXPR} from './live-inspect.mjs';

const TARGET_URL = 'https://www.msn.com/en-nz';

const binary = process.env.TEST_BROWSER || DEFAULT_BROWSER;
const distDir = resolve(process.env.TEST_DIST || DEFAULT_DIST_DIR);
const profile = await mkdtemp(join(tmpdir(), 'msn-feed-live-control-'));

const proc = spawn(
  binary,
  [
    '--headless=new',
    '--window-size=1280,900',
    '--no-first-run',
    '--disable-sync',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    '--load-extension=' + distDir,
    '--disable-extensions-except=' + distDir,
    'about:blank',
  ],
  {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true},
);

let cdp;
try {
  const ws = await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(Error('Browser start timed out')), 20000);
    proc.stderr.on('data', (chunk) => {
      const m = chunk.toString().match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        ok(m[1]);
      }
    });
    proc.once('error', (e) => {
      clearTimeout(timer);
      fail(e);
    });
    proc.once('exit', () => {
      clearTimeout(timer);
      fail(Error('Browser exited prematurely'));
    });
  });

  cdp = await CdpClient.connect(ws);
  const version = await cdp.send('Browser.getVersion');
  const sid = await attachPageSession(cdp);
  const send = (method, params = {}) => cdp.send(method, params, sid);
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
    if (result.exceptionDetails) throw Error(result.exceptionDetails.text);
    return result.result.value;
  };
  const wait = async (expression, tries = 60) => {
    for (let i = 0; i < tries; i++) {
      if (await evaluate(expression)) return true;
      await delay(150);
    }
    return false;
  };
  const navigate = async (url) => {
    const loaded = cdp.waitForEvent('Page.loadEventFired', (_, s) => s === sid, 30000);
    await send('Page.navigate', {url});
    await loaded;
  };

  await navigate('chrome://extensions/');
  const id = await evaluate(
    "chrome.developerPrivate.getExtensionsInfo().then(xs => xs.find(x => x.name === 'Quietpage')?.id)",
  );
  if (!id) throw Error('Quietpage extension not found');

  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `if (location.protocol === 'chrome-extension:') chrome.tabs.query = async () => [{url: ${JSON.stringify(TARGET_URL)}}];`,
  });

  console.log('=== Live MSN Feed + Shortcut Control (Pause -> Enable -> Pause) ===');
  console.log(`Browser : ${version.product} (${binary})`);
  console.log(`Ext Dist: ${distDir}`);
  console.log(`URL     : ${TARGET_URL} (unauthenticated, fresh profile)\n`);

  const rounds = [
    {label: 'round-1-paused', clickButton: '暂停此站点'},
    {label: 'round-2-enabled', clickButton: '恢复此站点'},
    {label: 'round-3-paused', clickButton: '暂停此站点'},
  ];
  const results = [];

  for (const round of rounds) {
    await navigate(`chrome-extension://${id}/popup.html`);
    const ready = await wait(`document.querySelector('#toggle')?.textContent === ${JSON.stringify(round.clickButton)}`);
    if (!ready) throw Error(`Popup did not show "${round.clickButton}" for ${round.label}`);
    await evaluate("document.querySelector('#toggle').click()");
    const saved = await wait("document.querySelector('#status')?.textContent.includes('刷新页面后生效')");
    if (!saved) throw Error(`Popup did not confirm pause toggle for ${round.label}`);

    await navigate(TARGET_URL);
    await wait(
      "performance.getEntriesByType('resource').some(e => e.name.startsWith('https://assets.msn.com/resolver/api/resolve/v3/config/'))",
      80,
    );
    await delay(3000);
    const shortcuts = inspectShortcutCounts(await send('DOMSnapshot.captureSnapshot', {computedStyles: []}));

    // Scroll down progressively to load river feed bands
    for (const y of [1200, 2400, 3800, 5600]) {
      await evaluate(`window.scrollTo(0, ${y})`);
      await delay(1200);
    }
    const feed = await evaluate(INSPECT_FEED_EXPR);

    const record = {round: round.label, shortcuts, feed};
    results.push(record);
    console.log(`[${round.label}]`);
    console.log(`  shortcuts: ${JSON.stringify(shortcuts)}`);
    console.log(`  feed     : ${JSON.stringify(feed)}`);
  }

  const [r1, r2, r3] = results;
  const liveFeedServedInAll =
    r1.feed.matchedInDom > 0 && r2.feed.matchedInDom > 0 && r3.feed.matchedInDom > 0;
  const liveFeedVerified =
    liveFeedServedInAll &&
    r1.feed.matchedVisible > 0 &&
    r2.feed.matchedVisible === 0 &&
    r2.feed.matchedHidden > 0 &&
    r2.feed.normalVisible > 0 &&
    r3.feed.matchedVisible > 0;

  console.log('\n--- Live Control Verdict ---');
  if (liveFeedVerified) {
    console.log('LIVE_FEED_VERIFIED: promoted feed cards visible in both paused rounds, hidden in DOM during enabled round while adjacent normal cards remained visible.');
  } else if (!liveFeedServedInAll) {
    console.log('LIVE_ACCEPTANCE_INCOMPLETE: at least one control round had 0 matched promoted feed cards served (online ad rotation / network variance).');
  } else {
    console.error('LIVE_FEED_FAILED: promoted feed cards were served but visibility did not match pause -> enable -> pause expectations.');
    process.exitCode = 1;
  }
} finally {
  if (cdp) await closeBrowserCleanly(proc, cdp);
  else proc.kill();
  if (dirname(profile) === resolve(tmpdir())) {
    await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
  }
}
