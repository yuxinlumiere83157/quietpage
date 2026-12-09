import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {attachPageSession, closeBrowserCleanly, inspectDist, launchBrowser} from '../perf/benchmark.mjs';
import {DEFAULT_BROWSER} from '../perf/lib.mjs';
import {INSPECT_FEED_EXPR} from './live-inspect.mjs';

const [dist, zip, output, pairCount = '6', comparison = 'site'] = process.argv.slice(2);
const pairs = Number(pairCount);
if (!output || !Number.isInteger(pairs) || pairs < 1 || !['site','rules-only'].includes(comparison))
  throw Error('Usage: live-lcp.mjs DIST ZIP OUTPUT [PAIRS] [site|rules-only]');
const artifact = await inspectDist(dist, {candidateZip:zip});
const feedUrl = 'https://www.msn.com/en-nz';
const rules = JSON.parse(await readFile(join(dist, 'anti_ad.json'), 'utf8'));
const blockRules = rules.filter(rule => rule.action.type === 'block');
const domainIds = new Map(blockRules.flatMap(r => r.condition.requestDomains.map(d => [d,r.id])));
function ruleFor(host) {
  for (let h = host; h.includes('.'); h = h.slice(h.indexOf('.') + 1)) {
    if (domainIds.has(h)) return domainIds.get(h);
  }
}
const hash = text => createHash('sha256').update(text).digest('hex');
// Only traverse open roots after the LCP observation window has ended.
function inspectContent(expand=false) {
  const roots = [document];
  for (const root of roots) {
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  const nodes = selector => roots.flatMap(root => [...root.querySelectorAll(selector)]);
  const visible = el => !!(el.getClientRects().length && el.getBoundingClientRect().height && getComputedStyle(el).visibility !== 'hidden');
  const text = el => el.innerText?.replace(/\s+/g, ' ').trim() || '';
  function ancestor(el, selector) {
    for(let node=el;node;node=node.parentElement || node.getRootNode().host) {
      if(node.matches?.(selector)) return node;
    }
  }
  const articleId = location.pathname.match(/\/ar-([a-z0-9]+)\/?$/i)?.[1];
  const owner = articleId && nodes('.consumption-page').find(node =>
    node.classList.contains('dwellTimeStartAllowed-' + articleId));
  const more = owner && nodes('button,[role=button]').find(el=>visible(el) &&
    ancestor(el,'.consumption-page')===owner && /^(continue reading|read full article)$/i.test(
      el.getAttribute('aria-label') || text(el)));
  if(expand && more) more.click();
  const headings = nodes('h1').filter(visible);
  const heading = headings.find(el=>owner && ancestor(el,'.consumption-page')===owner) || headings.find(el=>text(el));
  const primary = owner ? nodes('p').filter(p=>ancestor(p,'.consumption-page')===owner &&
    ancestor(p,'body.article-body') && visible(p)).map(text).filter(Boolean) : [];
  const urls = nodes('a[href]').filter(visible).map(a => a.href).filter(href => {
    try {
      const u = new URL(href);
      return u.origin === 'https://www.msn.com' && /^\/en-nz\/.*\/ar-[\w-]+/i.test(u.pathname);
    } catch { return false; }
  });
  const paragraphNodes = nodes('p').filter(el => {
    if (!visible(el) || text(el).length < 45) return false;
    let node = el;
    while (node) {
      if (node.matches?.('article,[itemprop="articleBody"],article-body,cp-article,cp-article-content')) return true;
      node = node.parentElement || node.getRootNode().host;
    }
    return false;
  });
  const paragraphs = paragraphNodes.map(text);
  return {heading:heading ? text(heading) : '', primary, primaryOwnerFound:!!owner, more:!!more, paragraphs, urls,
    ordinaryIds:nodes('cs-responsive-card:not([ad])').filter(visible).map(c=>c.id).filter(Boolean)};
}
const report = {comparison,startedAt:new Date().toISOString(),productVersion:artifact.manifestVersion,productSha256:artifact.deterministicZipSha256, observationMs:12000, pairs:[]};
let articleUrl = process.env.TEST_MSN_ARTICLE || null;
if (articleUrl) assert.equal(new URL(articleUrl).origin, new URL(feedUrl).origin);
const selected = process.env.TEST_MSN_PAGE || 'both';
assert.ok(['feed','article','both'].includes(selected));
const pages = selected==='both' ? ['feed','article'] : [selected];
if(selected==='article') assert.ok(articleUrl, 'Article-only measurement requires TEST_MSN_ARTICLE');
const prewarmed = process.env.TEST_MSN_PREWARM==='1';
if(prewarmed) assert.equal(selected,'feed','Symmetric prewarming uses the feed page');
report.profilePolicy = prewarmed ? 'independent-per-condition-one-previsit' : 'shared-per-pair';
const plan=[];
for(let pair=1;pair<=pairs;pair++) {
  const states = pair%2 ? [false,true] : [true,false];
  if(prewarmed) for(const state of states) plan.push({pair,states:[state]});
  else plan.push({pair,states});
}
for (const {pair,states} of plan) {
  const profileDir = await mkdtemp(join(tmpdir(), 'quietpage-lcp-'));
  let browser;
  try {
    const distDir = join(profileDir, 'extension');
    await mkdir(distDir);
    for (const f of artifact.files) await copyFile(join(dist, f.path), join(distDir, f.path));
    browser = await launchBrowser({browserBinary:DEFAULT_BROWSER, distDir, profileDir, loadExtension:true, live:true});
    const {cdp} = browser;
    report.browser = (await cdp.send('Browser.getVersion')).product;
    const sid = await attachPageSession(cdp);
    const send = (method, params = {}) => cdp.send(method, params, sid);
    const evaluate = async expression => {
      const r = await send('Runtime.evaluate', {expression, returnByValue:true, awaitPromise:true});
      if (r.exceptionDetails) throw Error(r.exceptionDetails.text);
      return r.result.value;
    };
    await send('Network.enable');
    await send('Network.setCacheDisabled', {cacheDisabled:true});
    async function navigate(url) {
      const event = cdp.waitForEvent('Page.domContentEventFired', (_,s)=>s===sid, 35000);
      const [res] = await Promise.all([send('Page.navigate', {url}), event]);
      if (res.errorText) throw Error('Navigation failed: ' + res.errorText);
      return res.loaderId;
    }
    await navigate('chrome://extensions/');
    const info = await evaluate("chrome.developerPrivate.getExtensionsInfo().then(xs=>xs.find(x=>x.name==='Quietpage'))");
    assert.equal(info?.version,artifact.manifestVersion); assert.equal(info.state,'ENABLED');
    await send('Page.addScriptToEvaluateOnNewDocument', {source:`
      if (location.protocol==='chrome-extension:') chrome.tabs.query=async()=>[{url:${JSON.stringify(feedUrl)}}];
      if (window===top && location.hostname==='www.msn.com') {
        window.__benchPaint=[];
        new PerformanceObserver(list=>{for(const e of list.getEntries()) window.__benchPaint.push({
          ms:e.startTime,size:e.size,tag:e.element?.tagName || null
        })}).observe({type:'largest-contentful-paint',buffered:true});
      }`});
    async function mode(enabled) {
      await navigate('chrome-extension://' + info.id + '/popup.html');
      const siteEnabled = comparison === 'rules-only' || enabled;
      const label = siteEnabled ? '暂停此站点' : '恢复此站点';
      const button = "document.querySelector('#toggle')";
      for (let i=0;i<60 && !(await evaluate(button+" && !"+button+".disabled && "+button+".textContent.includes('此站点')"));i++) await delay(100);
      if ((await evaluate(button+'.textContent')) !== label) {
        await evaluate(button+'.click()');
        for(let i=0;i<60 && (await evaluate(button+'.textContent'))!==label;i++) await delay(100);
      }
      assert.equal(await evaluate(button+'.textContent'),label);
      const paused = await evaluate("chrome.declarativeNetRequest.getDynamicRules().then(rs=>rs.some(r=>r.action.type==='allowAllRequests' && r.condition.urlFilter?.includes('www.msn.com')))");
      assert.equal(paused,!siteEnabled);
      if(comparison==='rules-only') {
        const change = enabled ? {enableRulesetIds:['anti_ad']} : {disableRulesetIds:['anti_ad']};
        await evaluate('chrome.declarativeNetRequest.updateEnabledRulesets('+JSON.stringify(change)+')');
      }
      const activeSets = await evaluate('chrome.declarativeNetRequest.getEnabledRulesets()');
      assert.equal(activeSets.includes('anti_ad'), comparison === 'site' || enabled);
    }
    async function visit(url,kind) {
      const traffic = new Map();
      const listen = (event, handler) => cdp.on('Network.' + event,(p,s)=>{if(s===sid)handler(p)});
      const off = [
        listen('requestWillBeSent',p=>{
          traffic.delete(p.requestId);
          const u = new URL(p.request.url), rule = ruleFor(u.hostname);
          if (rule) traffic.set(p.requestId,{loader:p.loaderId,host:u.hostname,rule,type:p.type,
            key:hash(p.request.method+' '+p.type+' '+p.request.url),
            endpoint:hash(p.request.method+' '+p.type+' '+u.origin+u.pathname)});
        }),
        listen('responseReceived',p=>{const t=traffic.get(p.requestId);if(t)t.status=p.response.status}),
        listen('loadingFinished',p=>{const t=traffic.get(p.requestId);if(t)t.finished=true}),
        listen('loadingFailed',p=>{const t=traffic.get(p.requestId);if(t)t.failure=p.errorText}),
      ];
      try {
        const loader = await navigate(url);
        await evaluate('new Promise(r=>setTimeout(r,Math.max(0,12000-performance.now())))');
        const p = await evaluate(`({page:location.origin+location.pathname,vis:document.visibilityState,at:performance.now(),
          lcp:window.__benchPaint?.filter(e=>e.ms<=12000).at(-1)??null})`);
        if (p.page.replace(/\/$/,'') !== url.replace(/\/$/,'')) throw Error('Unexpected final page: ' + p.page);
        const first = [...traffic.values()].filter(t=>t.loader===loader);
        const completed = first.filter(t=>t.finished && t.status>=200 && t.status<300);
        const blocked = first.filter(t=>t.failure==='net::ERR_BLOCKED_BY_CLIENT');
        let feed;
        if(kind==='feed') {
          for(const y of [1200,2400,3800,5600]) {await evaluate('window.scrollTo(0,'+y+')'); await delay(800);}
          const f = await evaluate(INSPECT_FEED_EXPR);
          feed = {ordinary:f.normalVisible,hiddenOrdinary:f.normalHidden,ads:f.matchedInDom,
            hiddenAds:f.matchedHidden,filterActive:f.filterActive};
        }
        let data = await evaluate('('+inspectContent.toString()+')()');
        const expanded = kind==='article' && data.more;
        if(expanded) {
          await evaluate('('+inspectContent.toString()+')(true)');
          await delay(1500);
          data = await evaluate('('+inspectContent.toString()+')()');
        }
        if(!articleUrl && data.urls.length) {
          const u=new URL(data.urls[0]); articleUrl=u.origin+u.pathname;
        }
        return {...p,kind,feed,ordinaryIds:data.ordinaryIds.map(hash),heading:hash(data.heading),hasHeading:!!data.heading,
          primary:data.primary.map(hash),primaryOwnerFound:data.primaryOwnerFound,primaryChars:data.primary.join('').length,
          expandClicked:expanded,expandStillPresent:data.more,
          paragraphs:data.paragraphs.map(hash),chars:data.paragraphs.join('').length,
          successes:completed.map(t=>({key:t.key,endpoint:t.endpoint,host:t.host,type:t.type})),clientBlocks:blocked.map(t=>({key:t.key,endpoint:t.endpoint,host:t.host,type:t.type,rule:t.rule})),
          otherFailures:first.filter(t=>t.failure && t.failure!=='net::ERR_BLOCKED_BY_CLIENT').length,
          failedEndpoints:first.filter(t=>t.failure && t.failure!=='net::ERR_BLOCKED_BY_CLIENT')
            .map(t=>({endpoint:t.endpoint,key:t.key,host:t.host,type:t.type,reason:t.failure}))};
      } finally {off.forEach(stop=>stop());}
    }
    let entry=report.pairs.find(p=>p.pair===pair);
    if(!entry) {entry={pair,runs:[]};report.pairs.push(entry);}
    for(const enabled of states) {
      await mode(enabled);
      if(prewarmed) {
        await navigate(feedUrl);
        await evaluate('new Promise(r=>setTimeout(r,Math.max(0,12000-performance.now())))');
        await navigate('about:blank');
      }
      for(const kind of pages) {
        const url = kind==='feed'?feedUrl:articleUrl;
        if(!url) continue;
        const sample=await visit(url,kind);
        entry.runs.push({enabled,...sample});
        await writeFile(output,JSON.stringify(report,null,2));
        console.log(pair,enabled,kind,sample.lcp?.ms,sample.feed?.ordinary,sample.paragraphs.length,sample.clientBlocks.length);
      }
    }
  } finally {
    try {if(browser) await closeBrowserCleanly(browser.proc,browser.cdp);}
    finally {await rm(profileDir,{recursive:true,force:true,maxRetries:5,retryDelay:300});}
  }
}
