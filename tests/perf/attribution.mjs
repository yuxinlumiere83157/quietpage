// Run on Windows with: node tests/perf/attribution.mjs DIST CANDIDATE.zip BROWSER.exe REPORT.json [mode]
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createOfflineServer, inspectDist, runSingleLaunch} from './benchmark.mjs';
import {BLOCKED_HOSTS, computePairedSummary, summarizeMetric} from './lib.mjs';

const args = process.argv.slice(2);
const mode = args[4] ?? 'components';
if (![4, 5].includes(args.length) || !['components', 'scale', 'idle'].includes(mode) || process.platform !== 'win32') {
  throw new Error('Usage on Windows: attribution.mjs DIST CANDIDATE.zip BROWSER.exe REPORT.json [components|scale|idle]');
}
const [distDir, candidateZip, browserBinary, output] = args.slice(0, 4).map(path => resolve(path));
const full = await inspectDist(distDir, {candidateZip});
const manifest = JSON.parse(await readFile(join(distDir, 'manifest.json'), 'utf8'));
const {manifest_version, name, version, minimum_chrome_version} = manifest;
const minimal = {manifest_version, name, version, minimum_chrome_version};
const dnr = {...minimal, permissions: ['declarativeNetRequest'], declarative_net_request: manifest.declarative_net_request};
const variants = mode === 'scale' ? {minimal, empty: dnr, small: dnr, dnr} : {minimal, dnr};
// Each variant occupies every slot and precedes every other variant once per four rounds.
const names = mode === 'scale' ? ['minimal', 'empty', 'small', 'dnr'] : ['none', 'minimal', 'dnr', 'full'];
const orders = mode === 'idle' ? [['dnr', 'full'], ['full', 'dnr']] :
  [[0,1,3,2], [1,2,0,3], [2,3,1,0], [3,0,2,1]].map(row => row.map(index => names[index]));
const scratch = await mkdtemp(join(tmpdir(), 'quietpage-attribution-'));
const server = createOfflineServer({allowedRequests: 60, blockedRequests: 0});
const runs = [];
try {
  for (const [variant, contents] of Object.entries(variants)) {
    await mkdir(join(scratch, variant));
    await writeFile(join(scratch, variant, 'manifest.json'), JSON.stringify(contents));
  }
  await copyFile(join(distDir, 'anti_ad.json'), join(scratch, 'dnr', 'anti_ad.json'));
  if (mode === 'scale') {
    const rules = JSON.parse(await readFile(join(distDir, 'anti_ad.json'), 'utf8'));
    const probe = BLOCKED_HOSTS[0];
    const rule = rules.find(rule => rule.condition.requestDomains.some(
      host => probe === host || probe.endsWith('.' + host)));
    if (!rule) throw new Error('Missing production probe rule');
    await writeFile(join(scratch, 'empty', 'anti_ad.json'), '[]');
    await writeFile(join(scratch, 'small', 'anti_ad.json'), JSON.stringify([
      {...rule, condition: {...rule.condition, requestDomains: [probe]}}
    ]));
  }
  const port = await server.start();
  const report = {mode, artifactSha256: full.deterministicZipSha256, variants, orders, runs};
  const rounds = mode === 'idle' ? 4 : 8;
  for (let round = 0; round < rounds; round++) {
    for (const [slot, variant] of orders[round % orders.length].entries()) {
      const filtering = ['dnr', 'full', 'small'].includes(variant);
      const synthetic = Object.hasOwn(variants, variant);
      const result = await runSingleLaunch({
        browserBinary, port, server, round: round + 1, slot: slot + 1,
        distDir: synthetic ? join(scratch, variant) : distDir,
        distStats: synthetic ? {manifestName: name, manifestVersion: version} : full,
        group: filtering ? 'extension' : 'baseline',
        ruleCost: false, loadExtension: variant !== 'none',
        idleSeconds: mode === 'idle' ? 45 : 0,
        allowedRequests: 60, blockedRequests: 0, warmNavs: 3, settleMs: 200,
      });
      runs.push({variant, ...result});
      await writeFile(output, JSON.stringify(report, null, 2));
      console.log('round', round + 1, variant, result.warmSummary.median, 'ms');
    }
  }
  report.comparisons = {};
  const contrasts = {
    scale: [['minimal', 'empty'], ['empty', 'small'], ['small', 'dnr'], ['minimal', 'dnr']],
    idle: [['dnr', 'full']],
    components: [['none', 'minimal'], ['minimal', 'dnr'], ['dnr', 'full'], ['none', 'full']],
  };
  for (const [before, after] of contrasts[mode]) {
    const paired = runs.filter(run => run.variant === before || run.variant === after)
      .map(run => ({...run, group: run.variant === before ? 'baseline' : 'extension'}));
    report.comparisons[after + 'Minus' + before] = computePairedSummary(paired);
  }
  if (mode === 'idle') {
    const pairs = runs.filter(run => run.variant === 'full').map(product => {
      const control = runs.find(run => run.variant === 'dnr' && run.round === product.round);
      const prefix = 'chrome-extension://' + product.postChecks.extensionInfo.id + '/';
      const active = urls => urls.some(url => url.startsWith(prefix));
      const early = product.warmMemory.privateMiB - control.warmMemory.privateMiB;
      const late = product.idleSample.memory.privateMiB - control.idleSample.memory.privateMiB;
      return {round: product.round, activeBefore: active(product.idleSample.before),
        activeAfter: active(product.idleSample.after), early, late, change: late - early};
    });
    report.idle = {pairs, gapBeforeMiB: summarizeMetric(pairs.map(p => p.early)),
      gapAfterMiB: summarizeMetric(pairs.map(p => p.late)),
      changeInGapMiB: summarizeMetric(pairs.map(p => p.change))};
  }
  await writeFile(output, JSON.stringify(report, null, 2));
} finally {
  await server.close();
  await rm(scratch, {recursive: true, force: true});
}
