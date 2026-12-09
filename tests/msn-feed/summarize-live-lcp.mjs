import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {summarizeMetric} from '../perf/lib.mjs';

const [input] = process.argv.slice(2);
if (!input) throw Error('Usage: node summarize-live-lcp.mjs REPORT.json');
const report = JSON.parse(await readFile(input, 'utf8'));
const summary = {comparison:report.comparison, browser:report.browser, productSha256:report.productSha256,
  observationMs:report.observationMs,profilePolicy:report.profilePolicy || 'shared-per-pair',pages:{}};
for (const kind of new Set(report.pairs.flatMap(p=>p.runs.map(r=>r.kind)))) {
  const rows = [];
  const disabledParagraphs = [];
  const enabledParagraphs = [];
  const endpointHosts = new Set();
  const exactHosts = new Set();
  const failureTransitions = new Map();
  for (const {pair,runs} of report.pairs) {
    const off = runs.find(r=>r.kind===kind && !r.enabled);
    const on = runs.find(r=>r.kind===kind && r.enabled);
    if (!off || !on) throw Error('Incomplete '+kind+' pair '+pair);
    assert.equal(off.page,on.page);
    const visible = [off,on].every(r=>r.vis==='visible' && r.lcp?.ms>0 && r.at>=report.observationMs);
    const row = {pair,firstEnabled:runs[0].enabled,validPaint:visible, offMs:off.lcp?.ms, onMs:on.lcp?.ms};
    if (visible) row.deltaMs = on.lcp.ms-off.lcp.ms;
    const okKeys = new Set(off.successes.map(t=>t.key));
    const okEndpoints = new Set(off.successes.map(t=>t.endpoint));
    const exact = on.clientBlocks.filter(t=>okKeys.has(t.key));
    const endpoints = on.clientBlocks.filter(t=>okEndpoints.has(t.endpoint));
    row.network = {blockedOff:off.clientBlocks.length, blockedOn:on.clientBlocks.length,
      exactMatches:exact.length, endpointMatches:endpoints.length,
      otherFailuresOff:off.otherFailures, otherFailuresOn:on.otherFailures};
    for (const t of exact) exactHosts.add(t.host);
    for (const t of endpoints) endpointHosts.add(t.host);
    for (const t of on.clientBlocks) {
      const previous = (off.failedEndpoints || []).filter(record=>record.endpoint===t.endpoint);
      for(const prior of previous) {
        const key = [t.host,t.type,prior.reason].join(' ');
        if (!failureTransitions.has(key)) failureTransitions.set(key,new Set());
        failureTransitions.get(key).add(pair);
      }
    }
    if (kind==='feed') {
      const ordinary = new Set(on.ordinaryIds);
      row.feed = {off:off.feed,on:on.feed, commonIds:new Set(off.ordinaryIds.filter(id=>ordinary.has(id))).size};
    } else {
      disabledParagraphs.push(off.paragraphs);
      enabledParagraphs.push(on.paragraphs);
      const identical = JSON.stringify(off.paragraphs)===JSON.stringify(on.paragraphs);
      // Check order and multiplicity, allowing extra paragraphs in the enabled response.
      let cursor=0;
      for (const paragraph of on.paragraphs) {
        if (paragraph === off.paragraphs[cursor]) cursor++;
      }
      row.article = {sameHeading:off.hasHeading && on.hasHeading && off.heading===on.heading,
        paragraphsOff:off.paragraphs.length, paragraphsOn:on.paragraphs.length,
        charsOff:off.chars, charsOn:on.chars, identical:identical && off.paragraphs.length>0,
        preservesOrderedText:off.paragraphs.length>0 && cursor===off.paragraphs.length};
      if (off.primaryOwnerFound && on.primaryOwnerFound) {
        let found=0;
        for(const hash of on.primary) if(hash===off.primary[found]) found++;
        row.article.primary = {offCount:off.primary.length,onCount:on.primary.length,
          charsOff:off.primaryChars,charsOn:on.primaryChars,
          sameText:off.primary.length>0 && JSON.stringify(off.primary)===JSON.stringify(on.primary),
          preservesOrderedText:off.primary.length>0 && found===off.primary.length};
      }
    }
    rows.push(row);
  }
  const deltas=rows.filter(r=>r.validPaint).map(r=>r.deltaMs);
  const page = {rows, lcpDeltaMs:deltas.length?summarizeMetric(deltas):null,
    exactHosts:[...exactHosts].sort(), endpointHosts:[...endpointHosts].sort(),
    failureTransitions:Object.fromEntries([...failureTransitions].map(([key,set])=>[key,set.size]))};
  if(disabledParagraphs.length) {
    const recurring = disabledParagraphs[0].filter(hash=>disabledParagraphs.every(group=>group.includes(hash)));
    page.recurringControlParagraphs = recurring.length;
    page.enabledWithOrderedRecurringParagraphs = enabledParagraphs.filter(group=>{
      let matched=0;
      for(const hash of group) if(hash===recurring[matched]) matched++;
      return recurring.length>0 && matched===recurring.length;
    }).length;
  }
  summary.pages[kind]=page;
}
console.log(JSON.stringify(summary,null,2));
