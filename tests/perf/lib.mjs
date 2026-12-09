import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const DEFAULT_BROWSER = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
export const DEFAULT_DIST_DIR = fileURLToPath(new URL('../../dist', import.meta.url));
export const ALLOWED_HOST = 'assets.perf-allow.test';
export const PAGE_HOST = 'perf-page.localhost';
export const BLOCKED_HOSTS = [
  '0.up.qingdaonews.com',
  '1.win7china.com',
  '2.win7china.com',
  '3.up.qingdaonews.com',
];

export function round2(value) {
  return Math.round(value * 100) / 100;
}

export function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function assertFiniteNumbers(values, fnName) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new RangeError(`${fnName} requires a non-empty array of finite numbers`);
  }
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new TypeError(`${fnName} received non-finite value: ${v}`);
    }
  }
}

export function quantile(sortedValues, p) {
  assertFiniteNumbers(sortedValues, 'quantile');
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
    throw new RangeError(`quantile p must be in [0, 1], got: ${p}`);
  }
  if (sortedValues.length === 1) return sortedValues[0];
  const idx = (sortedValues.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedValues[lo];
  const weight = idx - lo;
  return sortedValues[lo] * (1 - weight) + sortedValues[hi] * weight;
}

export function median(values) {
  assertFiniteNumbers(values, 'median');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function mean(values) {
  assertFiniteNumbers(values, 'mean');
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

export function summarizeMetric(values) {
  assertFiniteNumbers(values, 'summarizeMetric');
  const roundedRaw = values.map(round2);
  const sorted = [...values].sort((a, b) => a - b);
  const med = median(values);
  const q1 = quantile(sorted, 0.25);
  const q3 = quantile(sorted, 0.75);
  const iqr = q3 - q1;
  const mad = median(values.map((v) => Math.abs(v - med)));
  return {
    n: values.length,
    median: round2(med),
    mean: round2(mean(values)),
    min: round2(sorted[0]),
    max: round2(sorted[sorted.length - 1]),
    q1: round2(q1),
    q3: round2(q3),
    iqr: round2(iqr),
    mad: round2(mad),
    raw: roundedRaw,
  };
}

export function detectOutliers(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new RangeError('detectOutliers requires a non-empty array');
  }
  const values = items.map((item) => item.value);
  assertFiniteNumbers(values, 'detectOutliers');
  const sorted = [...values].sort((a, b) => a - b);
  const q1 = quantile(sorted, 0.25);
  const q3 = quantile(sorted, 0.75);
  const iqr = q3 - q1;
  const lowerFence = q1 - 1.5 * iqr;
  const upperFence = q3 + 1.5 * iqr;
  const outliers = items
    .filter((item) => item.value < lowerFence || item.value > upperFence)
    .map((item) => ({
      ...item,
      value: round2(item.value),
      direction: item.value > upperFence ? 'high' : 'low',
    }));
  return {
    method: 'tukey-1.5xIQR',
    q1: round2(q1),
    q3: round2(q3),
    iqr: round2(iqr),
    lowerFence: round2(lowerFence),
    upperFence: round2(upperFence),
    outliers,
  };
}

function binomialCoeff(n, k) {
  if (k < 0 || k > n) return 0;
  let result = 1;
  const m = Math.min(k, n - k);
  for (let i = 1; i <= m; i++) {
    result = (result * (n - m + i)) / i;
  }
  return result;
}

export function twoSidedSignTestPValue(positiveCount, negativeCount) {
  const n = positiveCount + negativeCount;
  if (n === 0) return 1;
  const k = Math.min(positiveCount, negativeCount);
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    tail += binomialCoeff(n, i);
  }
  return round4(Math.min(1, (2 * tail) / (2 ** n)));
}

export function assessPairedDelta(pairedMetric) {
  const {median: med, q1, q3, iqr, positiveCount, negativeCount} = pairedMetric;
  const signTestP = twoSidedSignTestPValue(positiveCount, negativeCount);
  const iqrExcludesZero = (q1 > 0 && q3 > 0) || (q1 < 0 && q3 < 0);
  const absMed = Math.abs(med);
  const effectToIqr = iqr > 0 ? round2(absMed / iqr) : absMed > 0 ? Number.POSITIVE_INFINITY : 0;
  const distinguishable =
    med !== 0 &&
    iqrExcludesZero &&
    signTestP <= 0.05 &&
    (iqr === 0 || absMed > iqr);

  return {
    distinguishable,
    verdict: distinguishable ? (med > 0 ? '高于无扩展' : '低于无扩展') : '本次分辨不出差异',
    signTestP,
    iqrExcludesZero,
    effectToIqr: Number.isFinite(effectToIqr) ? effectToIqr : null,
  };
}

export function summarizeLaunchWarmNavs(warmSamples) {
  if (!Array.isArray(warmSamples) || warmSamples.length === 0) {
    throw new RangeError('summarizeLaunchWarmNavs requires a non-empty array');
  }
  return summarizeMetric(warmSamples.map((w) => w.warmNavMs));
}

export function computePairedSummary(runs) {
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

  const rounds = [...byRound.values()].sort((a, b) => a.round - b.round);
  for (const r of rounds) {
    if (!r.baseline || !r.extension) {
      throw new Error(`Incomplete pair in round ${r.round}`);
    }
  }

  const extractors = {
    coldStartMs: (r) => r.cold.coldStartMs,
    warmNavLaunchMedianMs: (r) => summarizeLaunchWarmNavs(r.warm).median,
    warmNavLaunchMeanMs: (r) => summarizeLaunchWarmNavs(r.warm).mean,
    coldPrivateMiB: (r) => r.cold.memory.privateMiB,
    coldWorkingSetMiB: (r) => r.cold.memory.workingSetMiB,
    coldProcessCount: (r) => r.cold.memory.processCount,
    warmPrivateMiB: (r) => r.warmMemory.privateMiB,
    warmWorkingSetMiB: (r) => r.warmMemory.workingSetMiB,
    warmProcessCount: (r) => r.warmMemory.processCount,
  };

  const result = {};
  for (const [key, getVal] of Object.entries(extractors)) {
    const baseItems = [];
    const extItems = [];
    const deltaItems = [];
    const pairs = [];
    let positiveCount = 0;
    let negativeCount = 0;
    let zeroCount = 0;

    for (const r of rounds) {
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
    const assessment = assessPairedDelta(pairedStats);

    result[key] = {
      baseline: {
        ...summarizeMetric(baseItems.map((b) => b.value)),
        outliers: detectOutliers(baseItems),
      },
      extension: {
        ...summarizeMetric(extItems.map((e) => e.value)),
        outliers: detectOutliers(extItems),
      },
      pairedDelta: pairedStats,
      assessment,
    };
  }
  return result;
}

/**
 * Checks whether a Chrome extension match pattern covers a target URL.
 * Chrome match patterns ignore port numbers in the host component.
 */
export function matchPatternCoversUrl(pattern, targetUrl) {
  if (pattern === '<all_urls>') {
    const parsed = new URL(targetUrl);
    return ['http:', 'https:', 'file:', 'ftp:'].includes(parsed.protocol);
  }
  const m = String(pattern).match(/^(\*|http|https|file|ftp):\/\/([^/]*)(\/.*)$/);
  if (!m) return false;
  const [, schemePattern, hostPattern, pathPattern] = m;
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  const scheme = parsed.protocol.slice(0, -1);
  if (schemePattern === '*') {
    if (scheme !== 'http' && scheme !== 'https') return false;
  } else if (scheme !== schemePattern) {
    return false;
  }

  if (schemePattern !== 'file') {
    const host = parsed.hostname.toLowerCase();
    const hp = hostPattern.toLowerCase();
    if (hp === '*') {
      // matches any host
    } else if (hp.startsWith('*.')) {
      const suffix = hp.slice(2);
      if (host !== suffix && !host.endsWith('.' + suffix)) return false;
    } else if (host !== hp) {
      return false;
    }
  }

  const fullPath = parsed.pathname + parsed.search;
  const escaped = pathPattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`).test(fullPath);
}

/**
 * Counterbalanced interleaved schedule (AB / BA / AB / BA ...)
 * to reduce systematic drift from thermal throttling or background OS activity.
 */
export function buildInterleavedSchedule(rounds) {
  if (!Number.isInteger(rounds) || rounds < 1) {
    throw new RangeError(`rounds must be a positive integer, got: ${rounds}`);
  }
  const schedule = [];
  for (let r = 1; r <= rounds; r++) {
    const order = r % 2 === 1 ? ['baseline', 'extension'] : ['extension', 'baseline'];
    for (let slot = 0; slot < order.length; slot++) {
      schedule.push({round: r, slot: slot + 1, group: order[slot]});
    }
  }
  return schedule;
}

function parsePositiveInt(raw, name) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new RangeError(`${name} must be a positive integer, got: ${raw}`);
  }
  return n;
}

function parseNonNegativeInt(raw, name) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got: ${raw}`);
  }
  return n;
}

export function parseCliArgs(argv, env = process.env) {
  const opts = {
    browser: env.TEST_BROWSER || DEFAULT_BROWSER,
    distDir: DEFAULT_DIST_DIR,
    expectVersion: env.PERF_EXPECT_VERSION || null,
    candidateZip: env.PERF_CANDIDATE_ZIP ? resolve(env.PERF_CANDIDATE_ZIP) : null,
    rounds: parsePositiveInt(env.PERF_ROUNDS || '5', 'PERF_ROUNDS'),
    warmNavs: parsePositiveInt(env.PERF_WARM_NAVS || '3', 'PERF_WARM_NAVS'),
    allowedRequests: parsePositiveInt(env.PERF_ALLOWED_REQUESTS || '60', 'PERF_ALLOWED_REQUESTS'),
    blockedRequests: parseNonNegativeInt(env.PERF_BLOCKED_REQUESTS || '4', 'PERF_BLOCKED_REQUESTS'),
    settleMs: parseNonNegativeInt(env.PERF_SETTLE_MS || '200', 'PERF_SETTLE_MS'),
    json: false,
    out: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option ${arg}`);
      }
      return argv[++i];
    };
    switch (arg) {
      case '--rule-cost':
        opts.ruleCost = true;
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--json':
        opts.json = true;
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
      case '--rounds':
        opts.rounds = parsePositiveInt(next(), '--rounds');
        break;
      case '--warm-navs':
        opts.warmNavs = parsePositiveInt(next(), '--warm-navs');
        break;
      case '--allowed-requests':
        opts.allowedRequests = parsePositiveInt(next(), '--allowed-requests');
        break;
      case '--blocked-requests':
        opts.blockedRequests = parseNonNegativeInt(next(), '--blocked-requests');
        break;
      case '--settle-ms':
        opts.settleMs = parseNonNegativeInt(next(), '--settle-ms');
        break;
      case '--out':
        opts.out = resolve(next());
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

export function verifyNavigationResult({
  group,
  navId,
  expectedAllowed,
  expectedBlocked,
  pageResult,
  serverCounts,
}) {
  assert.ok(pageResult && pageResult.done === true, `[${group} ${navId}] page did not reach done state`);
  assert.equal(pageResult.navId, navId, `[${group} ${navId}] navId mismatch`);
  assert.equal(
    pageResult.totalInitiated,
    expectedAllowed + expectedBlocked,
    `[${group} ${navId}] initiated subresource count mismatch`,
  );
  assert.equal(
    pageResult.allowedLoaded,
    expectedAllowed,
    `[${group} ${navId}] allowed subresources loaded mismatch`,
  );
  assert.equal(
    pageResult.allowedFailed,
    0,
    `[${group} ${navId}] unexpected allowed subresource failures`,
  );
  assert.equal(serverCounts.docHits, 1, `[${group} ${navId}] document server hit count mismatch`);
  assert.equal(
    serverCounts.allowedHits,
    expectedAllowed,
    `[${group} ${navId}] allowed server hit count mismatch`,
  );
  assert.equal(
    serverCounts.unexpectedHits,
    0,
    `[${group} ${navId}] unexpected server requests observed`,
  );

  if (group === 'baseline') {
    assert.equal(
      pageResult.blockedLoaded,
      expectedBlocked,
      `[baseline ${navId}] probe ad requests should load without extension (serverCounts=${JSON.stringify(serverCounts)}, failedUrls=${JSON.stringify(pageResult.failedUrls || [])})`,
    );
    assert.equal(
      pageResult.blockedFailed,
      0,
      `[baseline ${navId}] probe ad requests should not fail without extension`,
    );
    assert.equal(
      serverCounts.blockedHits,
      expectedBlocked,
      `[baseline ${navId}] probe ad requests should reach local server without extension`,
    );
  } else if (group === 'extension') {
    assert.equal(
      pageResult.blockedLoaded,
      0,
      `[extension ${navId}] probe ad requests must be blocked by dist DNR rules`,
    );
    assert.equal(
      pageResult.blockedFailed,
      expectedBlocked,
      `[extension ${navId}] all probe ad requests must fail as blocked`,
    );
    assert.equal(
      serverCounts.blockedHits,
      0,
      `[extension ${navId}] blocked probe requests must not reach local server`,
    );
  } else {
    throw new Error(`Unknown group: ${group}`);
  }
}

function formatDelta(baseVal, extVal, unit) {
  const diff = round2(extVal - baseVal);
  const sign = diff > 0 ? '+' : '';
  const pct = baseVal !== 0 ? round2(((extVal - baseVal) / baseVal) * 100) : 0;
  const pctSign = pct > 0 ? '+' : '';
  return `${sign}${diff} ${unit} (${pctSign}${pct}%)`;
}

function formatSigned(val, unit) {
  const sign = val > 0 ? '+' : '';
  return `${sign}${val} ${unit}`;
}

export function formatReport(report) {
  const {meta, config, memorySpec, verification, summary, pairedSummary} = report;
  const lines = [];
  lines.push('=== Quietpage Browser Performance Baseline (Windows Local) ===');
  lines.push(`Timestamp       : ${meta.timestamp}`);
  lines.push(`Host OS         : ${meta.os} | Node ${meta.nodeVersion}`);
  lines.push(`CPU / RAM       : ${meta.cpuModel} (${meta.cpuCores} logical cores) | ${meta.totalMemGiB} GiB RAM`);
  lines.push(`Browser Binary  : ${meta.browserBinary}`);
  lines.push(`Browser Version : ${meta.browserVersion.product} (revision ${meta.browserVersion.revision}, V8 ${meta.browserVersion.jsVersion})`);
  const verStr = meta.distStats.manifestVersion ? `v${meta.distStats.manifestVersion}, ` : '';
  lines.push(`Extension Dist  : ${config.distDir} (${verStr}${meta.distStats.rules} rules, ${meta.distStats.domains} domains, ${meta.distStats.totalBytes} bytes)`);
  if (meta.distStats.deterministicZipSha256) {
    lines.push(`Artifact ZIP    : sha256=${meta.distStats.deterministicZipSha256}`);
  }
  if (meta.distStats.candidateZip) {
    lines.push(`Candidate ZIP   : ${meta.distStats.candidateZip.path} (sha256=${meta.distStats.candidateZip.sha256}, match=${meta.distStats.candidateZip.matchesDist})`);
  }
  if (Array.isArray(meta.distStats.files) && meta.distStats.files.length > 0) {
    lines.push(`Dist Files (${meta.distStats.files.length})  : ${meta.distStats.files.map((f) => `${f.path}(${f.bytes}B, ${f.sha256.slice(0, 12)})`).join(', ')}`);
  }
  lines.push('');
  lines.push('--- Test Design & Fixed Workload ---');
  if (config.ruleCost) lines.push('Groups: baseline = loaded empty DNR ruleset; extension = loaded full ruleset. Post-measurement checks excluded.');
  if (config.workloadKind) lines.push(`Workload Kind        : ${config.workloadKind}`);
  lines.push(`Rounds (Interleaved) : ${config.rounds} rounds (AB/BA order: ${config.executionOrder.join(' -> ')})`);
  lines.push(`Navigations / Launch : 1 cold start + ${config.warmNavs} warm navigations (Cache-Control: no-store)`);
  lines.push(`Fixed Requests / Nav : ${config.totalRequestsPerNav} total = 1 document + ${config.allowedRequests} allowed 3p (${ALLOWED_HOST}) + ${config.blockedRequests} blocked 3p probes (${config.blockedHostsUsed.join(', ')})`);
  lines.push(`Offline Isolation    : 127.0.0.1 loopback server, --no-proxy-server, --host-resolver-rules`);
  if (config.launchArgs) {
    lines.push(`Launch Args (base)   : ${config.launchArgs.baseline.join(' ')}`);
    lines.push(`Launch Args (ext)    : ${config.launchArgs.extension.join(' ')}`);
  }
  if (config.cachePolicy) {
    lines.push(`Cold Start Scope     : ${config.cachePolicy.coldStartScope}`);
    lines.push(`HTTP / Fetch Cache   : ${config.cachePolicy.httpCache}`);
    lines.push(`Extension Index      : ${config.cachePolicy.extensionRulesetIndex}`);
    lines.push(`OS Page Cache        : ${config.cachePolicy.osPageCache}`);
  }
  lines.push('');
  lines.push('--- Memory Metric Definition ---');
  lines.push(`Process Scope   : ${memorySpec.processScope}`);
  lines.push(`Cold Sample At  : ${memorySpec.coldSamplingMoment}`);
  lines.push(`Warm Sample At  : ${memorySpec.warmSamplingMoment}`);
  lines.push(`Counters        : ${memorySpec.counters}`);
  lines.push('');
  lines.push('--- Verification Summary ---');
  lines.push(`Status          : PASS (${verification.totalNavigationsVerified} navigations verified, 0 failures)`);
  lines.push(`Baseline Server : ${verification.baseline.docHits} docs, ${verification.baseline.allowedHits} allowed 3p, ${verification.baseline.blockedHits} probe 3p reached server`);
  lines.push(`Extension Server: ${verification.extension.docHits} docs, ${verification.extension.allowedHits} allowed 3p, ${verification.extension.blockedHits} probe 3p reached server (${verification.extension.blockedVerified} blocked by DNR)`);
  if (verification.siteScriptScope) {
    const scope = verification.siteScriptScope;
    lines.push(`Site Script Scope: staticContentScripts=${scope.staticContentScriptCount}, hostPermissions=[${scope.hostPermissions.join(', ')}], runtimeRegistered=[${scope.registeredScripts.map((s) => `${s.id}(${s.matches.join(',')})`).join('; ')}], generalPageMatched=${scope.generalPageMatched}`);
  }
  lines.push('');
  lines.push('--- Metrics Summary (Sample Count, Median, Raw Values) ---');

  const metrics = [
    ['coldStartMs', 'Cold Start (spawn -> load + requests done)', 'ms'],
    ['warmNavMs', 'Warm Navigation (navigate -> load + requests done)', 'ms'],
    ['coldWorkingSetMiB', 'Cold Memory - Working Set (process tree)', 'MiB'],
    ['coldPrivateMiB', 'Cold Memory - Private Bytes (process tree)', 'MiB'],
    ['warmWorkingSetMiB', 'Warm Memory - Working Set (process tree)', 'MiB'],
    ['warmPrivateMiB', 'Warm Memory - Private Bytes (process tree)', 'MiB'],
    ['coldProcessCount', 'Cold Process Count (process tree)', 'procs'],
    ['warmProcessCount', 'Warm Process Count (process tree)', 'procs'],
  ];

  for (const [key, label, unit] of metrics) {
    const b = summary.baseline[key];
    const e = summary.extension[key];
    lines.push('');
    lines.push(`[${label}]`);
    lines.push(`  baseline  : n=${b.n}, median=${b.median} ${unit} (min=${b.min}, max=${b.max})`);
    lines.push(`              raw=[${b.raw.join(', ')}]`);
    lines.push(`  extension : n=${e.n}, median=${e.median} ${unit} (min=${e.min}, max=${e.max})`);
    lines.push(`              raw=[${e.raw.join(', ')}]`);
    lines.push(`  delta     : ${formatDelta(b.median, e.median, unit)}`);
  }

  if (pairedSummary) {
    lines.push('');
    lines.push('--- Paired Per-Round Summary (Per-Launch Aggregated Warm Navs) ---');
    const pairedMetrics = [
      ['coldStartMs', 'Cold Start (paired)', 'ms'],
      ['warmNavLaunchMedianMs', 'Warm Navigation (per-launch median, paired)', 'ms'],
      ['warmNavLaunchMeanMs', 'Warm Navigation (per-launch mean, paired)', 'ms'],
      ['coldPrivateMiB', 'Cold Private Bytes (paired)', 'MiB'],
      ['coldWorkingSetMiB', 'Cold Working Set (paired)', 'MiB'],
      ['coldProcessCount', 'Cold Process Count (paired)', 'procs'],
      ['warmPrivateMiB', 'Warm Private Bytes (paired)', 'MiB'],
      ['warmWorkingSetMiB', 'Warm Working Set (paired)', 'MiB'],
      ['warmProcessCount', 'Warm Process Count (paired)', 'procs'],
    ];
    for (const [key, label, unit] of pairedMetrics) {
      const m = pairedSummary[key];
      if (!m) continue;
      const d = m.pairedDelta;
      const a = m.assessment;
      lines.push('');
      lines.push(`[${label}]`);
      lines.push(`  baseline  : median=${m.baseline.median} ${unit}, IQR=${m.baseline.iqr} (min=${m.baseline.min}, max=${m.baseline.max}), raw=[${m.baseline.raw.join(', ')}]`);
      lines.push(`  extension : median=${m.extension.median} ${unit}, IQR=${m.extension.iqr} (min=${m.extension.min}, max=${m.extension.max}), raw=[${m.extension.raw.join(', ')}]`);
      lines.push(`  paired Δ  : n=${d.n}, median=${formatSigned(d.median, unit)}, IQR=${d.iqr} [Q1=${d.q1}, Q3=${d.q3}], min=${d.min}, max=${d.max}, signs=(+${d.positiveCount}/-${d.negativeCount}/0:${d.zeroCount}), signTestP=${a.signTestP}`);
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
  lines.push('--- Environmental Noise Notes ---');
  lines.push('1. Windows Defender / third-party AV / local HTTP inspection (e.g. Web AV script injection or URL filtering)');
  lines.push('   may scan freshly created temp profiles, dist/anti_ad.json, or loopback HTTP traffic on cold start.');
  lines.push('2. Background Windows services, OS scheduler jitter, and CPU boost/thermal state affect millisecond timings.');
  lines.push('3. Headless Chromium/Edge startup spawns multiple helper processes whose timing varies slightly across launches.');
  lines.push('4. Mitigations applied: AB/BA interleaved execution, fresh --user-data-dir per launch, offline loopback server,');
  lines.push('   --host-resolver-rules="MAP * 127.0.0.1", Cache-Control: no-store on all responses, and medians + raw samples.');

  return lines.join('\n');
}
