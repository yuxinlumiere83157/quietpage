import http from 'node:http';
import {attachPageSession, closeBrowserCleanly, launchBrowser} from './tests/perf/benchmark.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const extension = fileURLToPath(new URL('dist-demo',import.meta.url));
const binary = process.env.TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
let hits = 0;
let domainHits = 0;
let easyListHits = 0;
// EasyList path rule `||000webhost.com/images/banners/` (a DNR urlFilter) on a
// host that is not domain-blocked. `||host/` needs `/` right after the host, so
// these URLs carry no port: MAP * 127.0.0.1 sends them to loopback port 80, and
// the outcome is read from CDP (blocked by the extension, or sent).
const PATH_BLOCKED = 'http://000webhost.com/images/banners/path-check.png';
const PATH_CONTROL = 'http://000webhost.com/images/path-control.png';
const server = http.createServer((req,res) => {
  const {pathname} = new URL(req.url, 'http://localhost');
  if (pathname === '/list-check.png') domainHits++;
  if (pathname === '/easylist-check.png') easyListHits++;
  if (pathname === '/sponsor.gif') hits++;
  if (pathname === '/feed.json' || pathname === '/normal.json') {
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({items:[{type:'story'},{type:'ad'}]}));
  } else if (pathname === '/') {
    res.setHeader('Content-Type','text/html');
    res.end(`<div class="filter-lab-card">sponsor</div><img src="http://127.0.0.1:${server.address().port}/sponsor.gif">
      <img src="http://000491b06a.com:${server.address().port}/list-check.png">
      <img src="http://05f73acfe5.com:${server.address().port}/easylist-check.png">
      <img src="${PATH_BLOCKED}"><img src="${PATH_CONTROL}">
      <output></output><script>(async()=>{
        const types=async p=>(await (await fetch(p)).json()).items.map(x=>x.type).join(',');
        document.querySelector('output').textContent=[await types('/feed.json?page=1'),await types('/normal.json?page=1'),
          getComputedStyle(document.querySelector('.filter-lab-card')).display].join('|');
      })()</script>`);
  } else res.end();
});
await new Promise(r => server.listen(0,'127.0.0.1',r));
try {
  for (const enabled of [false,true]) {
    hits = 0;
    domainHits = 0;
    easyListHits = 0;
    const pathOutcome = {};
    const profile = await mkdtemp(resolve(tmpdir(),'site-filter-smoke-'));
    let browser;
    let result;
    try {
      browser = await launchBrowser({browserBinary:binary, distDir:extension, loadExtension:enabled, profileDir:profile});
      const sid = await attachPageSession(browser.cdp);
      const pathUrls = new Map();
      browser.cdp.on('Network.requestWillBeSent', ({requestId, request}, id) => {
        if (id === sid && [PATH_BLOCKED, PATH_CONTROL].includes(request.url)) pathUrls.set(requestId, request.url);
      });
      const settle = (requestId, outcome) => {
        const url = pathUrls.get(requestId);
        if (url && !pathOutcome[url]) pathOutcome[url] = outcome;
      };
      browser.cdp.on('Network.loadingFailed', ({requestId, errorText}, id) => {
        if (id === sid) settle(requestId, errorText === 'net::ERR_BLOCKED_BY_CLIENT' ? 'blocked' : 'sent');
      });
      browser.cdp.on('Network.responseReceived', ({requestId}, id) => {
        if (id === sid) settle(requestId, 'sent');
      });
      await browser.cdp.send('Network.enable', {}, sid);
      const loaded = browser.cdp.waitForEvent('Page.loadEventFired', (_, id) => id === sid);
      await browser.cdp.send('Page.navigate', {url:'http://filter-demo.localhost:'+server.address().port+'/'}, sid);
      await loaded;
      for (let attempt = 0; attempt < 100; attempt++) {
        const reply = await browser.cdp.send('Runtime.evaluate', {expression:"document.querySelector('output')?.textContent"}, sid);
        result = reply.result.value;
        if (result && pathOutcome[PATH_BLOCKED] && pathOutcome[PATH_CONTROL]) break;
        await delay(50);
      }
    } finally {
      if (browser) await closeBrowserCleanly(browser.proc, browser.cdp);
      if (resolve(profile, '..') === resolve(tmpdir())) {
        await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:250});
      }
    }
    console.log({enabled,result,hits,domainHits,easyListHits,pathBlocked:pathOutcome[PATH_BLOCKED],pathControl:pathOutcome[PATH_CONTROL]});
    assert.equal(result,enabled?'story|story,ad|none':'story,ad|story,ad|block');
    assert.equal(hits,enabled?0:1);
    assert.equal(domainHits,enabled?0:1);
    assert.equal(easyListHits,enabled?0:1);
    assert.equal(pathOutcome[PATH_BLOCKED],enabled?'blocked':'sent');
    assert.equal(pathOutcome[PATH_CONTROL],'sent');
  }
} finally { server.close(); }
