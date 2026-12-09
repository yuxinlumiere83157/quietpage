import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {attachPageSession, closeBrowserCleanly} from '../perf/benchmark.mjs';
import {CdpClient} from '../perf/cdp.mjs';
import {DEFAULT_BROWSER, DEFAULT_DIST_DIR} from '../perf/lib.mjs';

// Count laid-out text across nested shadow roots, scoped to MSN shortcut tiles.
function shortcutCounts({documents, strings}) {
  const {nodes, layout} = documents[0];
  const tiles = new Map();
  for (let i = 0; i < layout.nodeIndex.length; i++) {
    const [, y, width, height] = layout.bounds[i];
    if (!width || !height || y < 0 || y > 800) continue;
    let node = layout.nodeIndex[i];
    while (node >= 0 && strings[nodes.nodeName[node]].toLowerCase() !== 'me-stripe-tile') {
      node = nodes.parentIndex[node];
    }
    if (node < 0) continue;
    if (!tiles.has(node)) tiles.set(node, []);
    const text = strings[layout.text[i]];
    if (text) tiles.get(node).push(text.trim());
  }
  const labels = [...tiles.values()].map(parts => parts.join(' '));
  return {tiles:labels.length, sponsored:labels.filter(t => /Sponsored/i.test(t)).length,
    outlook:labels.some(t => /Outlook/i.test(t)), store:labels.some(t => /Microsoft Store/i.test(t))};
}

const profile = await mkdtemp(join(tmpdir(),'msn-live-check-'));
const proc = spawn(DEFAULT_BROWSER, ['--headless=new','--no-first-run','--disable-sync','--remote-debugging-port=0',
  '--user-data-dir='+profile,'--load-extension='+DEFAULT_DIST_DIR,'--disable-extensions-except='+DEFAULT_DIST_DIR,
  'about:blank'], {stdio:['ignore','ignore','pipe'],windowsHide:true});
let cdp;
try {
  const ws = await new Promise((ok,fail) => {
    const timer = setTimeout(() => fail(Error('Browser start timed out')),20000);
    proc.stderr.on('data', chunk => {
      const m = chunk.toString().match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {clearTimeout(timer);ok(m[1]);}
    });
    proc.once('error', e => {clearTimeout(timer);fail(e);});
    proc.once('exit', () => {clearTimeout(timer);fail(Error('Browser exited'));});
  });
  cdp = await CdpClient.connect(ws);
  const sid = await attachPageSession(cdp);
  const send = (method, params={}) => cdp.send(method,params,sid);
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if (result.exceptionDetails) throw Error(result.exceptionDetails.text);
    return result.result.value;
  };
  const wait = async expression => {
    for (let i=0;i<60;i++) {if (await evaluate(expression)) return; await delay(150);}
    throw Error('Condition timed out: '+expression);
  };
  const navigate = async url => {
    const loaded = cdp.waitForEvent('Page.loadEventFired',(_,s) => s === sid);
    await send('Page.navigate',{url}); await loaded;
  };
  await navigate('edge://extensions/');
  const id = await evaluate("chrome.developerPrivate.getExtensionsInfo().then(xs=>xs.find(x=>x.name==='Quietpage').id)");
  await send('Page.addScriptToEvaluateOnNewDocument',{source:
    "if(location.protocol==='chrome-extension:') chrome.tabs.query=async()=>[{url:'https://www.msn.com/en-nz'}]"});
  const observations = [];
  for (const action of ['暂停此站点','恢复此站点','暂停此站点']) {
    await navigate('chrome-extension://'+id+'/popup.html');
    await wait("document.querySelector('#toggle')?.textContent==="+JSON.stringify(action));
    await evaluate("document.querySelector('#toggle').click()");
    await wait("document.querySelector('#status').textContent.includes('刷新页面后生效')");
    await navigate('https://www.msn.com/en-nz');
    await wait("performance.getEntriesByType('resource').some(e=>e.name.startsWith('https://assets.msn.com/resolver/api/resolve/v3/config/'))");
    await delay(3500);
    const counts = shortcutCounts(await send('DOMSnapshot.captureSnapshot',{computedStyles:[]}));
    console.log(action,counts);
    observations.push(counts);
  }
  const [before,active,after] = observations;
  assert.ok(before.sponsored && after.sponsored, 'Missing labeled ads in a paused control');
  assert.ok(observations.every(x => x.outlook && x.store), 'Missing ordinary shortcut control');
  assert.equal(active.sponsored,0);
} finally {
  if (cdp) await closeBrowserCleanly(proc,cdp); else proc.kill();
  if (dirname(profile) === resolve(tmpdir())) await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:250});
}
