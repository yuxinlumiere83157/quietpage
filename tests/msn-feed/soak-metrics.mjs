import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {round2, summarizeMetric} from '../perf/lib.mjs';

const execFileAsync = promisify(execFile);
const MIB = 1024 * 1024;

/**
 * Walks descendants of rootPid from a flat process snapshot while rejecting
 * Windows PID-reuse false positives (CreationDate < parent CreationDate).
 */
export function selectProcessTree(allProcs, rootPid) {
  const byPid = new Map();
  const byParent = new Map();
  for (const p of allProcs) {
    const pid = Number(p.pid);
    const ppid = Number(p.parentPid);
    byPid.set(pid, p);
    let list = byParent.get(ppid);
    if (!list) {
      list = [];
      byParent.set(ppid, list);
    }
    list.push(p);
  }

  const selected = new Map();
  const queue = [Number(rootPid)];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (selected.has(cur)) continue;
    const proc = byPid.get(cur);
    if (!proc) continue;
    selected.set(cur, proc);
    const children = byParent.get(cur) || [];
    for (const child of children) {
      if (
        typeof proc.creationTimeMs === 'number' &&
        typeof child.creationTimeMs === 'number' &&
        child.creationTimeMs < proc.creationTimeMs
      ) {
        continue;
      }
      queue.push(Number(child.pid));
    }
  }

  return [...selected.values()];
}

/**
 * Identifies the primary page renderer process inside a Chromium/Edge process tree.
 * Excludes extension renderers (`--extension-process`). If `preferredPid` is still alive
 * in the tree, keeps tracking that exact PID; otherwise matches the candidate whose CPU time
 * is closest to `cdpProcessTimeMs` (when provided) or the highest-CPU non-extension renderer.
 */
export function pickPageRendererProcess(procs, {preferredPid = null, cdpProcessTimeMs = null} = {}) {
  if (preferredPid !== null) {
    const exact = procs.find((p) => p.pid === preferredPid);
    if (exact) return exact;
  }
  const candidates = procs.filter((p) => p.processType === 'renderer' && !p.isExtensionProcess);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  if (typeof cdpProcessTimeMs === 'number' && Number.isFinite(cdpProcessTimeMs)) {
    let best = candidates[0];
    let bestDiff = Math.abs(candidates[0].cpuMs - cdpProcessTimeMs);
    for (let i = 1; i < candidates.length; i += 1) {
      const diff = Math.abs(candidates[i].cpuMs - cdpProcessTimeMs);
      if (diff < bestDiff) {
        best = candidates[i];
        bestDiff = diff;
      }
    }
    return best;
  }

  return candidates.reduce((best, cur) => (cur.cpuMs > best.cpuMs ? cur : best), candidates[0]);
}

/**
 * Samples Windows OS CPU time (UserModeTime + KernelModeTime in ms) and memory
 * (WorkingSetSize, PrivatePageCount in MiB) for the entire browser process tree
 * and the matched page renderer process.
 */
export async function sampleWindowsBrowserTree(rootPid, {preferredRendererPid = null, cdpProcessTimeMs = null} = {}) {
  const psScript = [
    `$rootPid = ${Number(rootPid)}`,
    `$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize, PrivatePageCount, UserModeTime, KernelModeTime, CreationDate, CommandLine`,
    `$byPid = @{}`,
    `$byParent = @{}`,
    `foreach ($p in $all) {`,
    `  $pidInt = [int]$p.ProcessId`,
    `  $ppid = [int]$p.ParentProcessId`,
    `  $byPid[$pidInt] = $p`,
    `  if (-not $byParent.ContainsKey($ppid)) { $byParent[$ppid] = New-Object System.Collections.Generic.List[object] }`,
    `  $byParent[$ppid].Add($p)`,
    `}`,
    `$selected = @{}`,
    `$queue = New-Object System.Collections.Generic.Queue[int]`,
    `$queue.Enqueue($rootPid)`,
    `while ($queue.Count -gt 0) {`,
    `  $cur = $queue.Dequeue()`,
    `  if ($selected.ContainsKey($cur)) { continue }`,
    `  $proc = $byPid[$cur]`,
    `  if ($null -ne $proc) {`,
    `    $selected[$cur] = $proc`,
    `    if ($byParent.ContainsKey($cur)) {`,
    `      foreach ($child in $byParent[$cur]) {`,
    `        if ($null -ne $proc.CreationDate -and $null -ne $child.CreationDate -and $child.CreationDate -lt $proc.CreationDate) { continue }`,
    `        $queue.Enqueue([int]$child.ProcessId)`,
    `      }`,
    `    }`,
    `  }`,
    `}`,
    `$items = @($selected.Values | ForEach-Object {`,
    `  $createdMs = if ($null -ne $_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { $null }`,
    `  $cmd = if ($null -ne $_.CommandLine) { [string]$_.CommandLine } else { '' }`,
    `  $ptype = 'browser'`,
    `  if ($cmd -match '--type=([^\\s"]+)') { $ptype = $Matches[1] }`,
    `  $isExt = $cmd.Contains('--extension-process')`,
    `  [PSCustomObject]@{`,
    `    pid = [int]$_.ProcessId`,
    `    parentPid = [int]$_.ParentProcessId`,
    `    name = $_.Name`,
    `    processType = $ptype`,
    `    isExtensionProcess = [bool]$isExt`,
    `    creationTimeMs = $createdMs`,
    `    workingSetBytes = [double]$_.WorkingSetSize`,
    `    privateBytes = [double]$_.PrivatePageCount`,
    `    userTime100ns = [double]$_.UserModeTime`,
    `    kernelTime100ns = [double]$_.KernelModeTime`,
    `  }`,
    `})`,
    `$items | ConvertTo-Json -Compress`,
  ].join('\n');

  const {stdout} = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    {timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024},
  );

  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error(`No browser processes found for rootPid=${rootPid}`);
  }
  const parsed = JSON.parse(trimmed);
  const rawProcs = Array.isArray(parsed) ? parsed : [parsed];
  const procs = selectProcessTree(rawProcs, rootPid).map((p) => {
    const userCpuMs = (Number(p.userTime100ns) || 0) / 10000;
    const kernelCpuMs = (Number(p.kernelTime100ns) || 0) / 10000;
    return {
      pid: p.pid,
      parentPid: p.parentPid,
      name: p.name,
      processType: p.processType,
      isExtensionProcess: Boolean(p.isExtensionProcess),
      workingSetMiB: round2((Number(p.workingSetBytes) || 0) / MIB),
      privateMiB: round2((Number(p.privateBytes) || 0) / MIB),
      userCpuMs: round2(userCpuMs),
      kernelCpuMs: round2(kernelCpuMs),
      cpuMs: round2(userCpuMs + kernelCpuMs),
    };
  });

  let treeWorkingSetMiB = 0;
  let treePrivateMiB = 0;
  let treeUserCpuMs = 0;
  let treeKernelCpuMs = 0;
  for (const p of procs) {
    treeWorkingSetMiB += p.workingSetMiB;
    treePrivateMiB += p.privateMiB;
    treeUserCpuMs += p.userCpuMs;
    treeKernelCpuMs += p.kernelCpuMs;
  }

  const rendererCandidates = procs
    .filter((p) => p.processType === 'renderer' && !p.isExtensionProcess)
    .map((p) => ({
      pid: p.pid,
      userCpuMs: p.userCpuMs,
      kernelCpuMs: p.kernelCpuMs,
      cpuMs: p.cpuMs,
      privateMiB: p.privateMiB,
      workingSetMiB: p.workingSetMiB,
    }));

  const renderer = pickPageRendererProcess(procs, {
    preferredPid: preferredRendererPid,
    cdpProcessTimeMs,
  });

  return {
    processCount: procs.length,
    treeWorkingSetMiB: round2(treeWorkingSetMiB),
    treePrivateMiB: round2(treePrivateMiB),
    treeUserCpuMs: round2(treeUserCpuMs),
    treeKernelCpuMs: round2(treeKernelCpuMs),
    treeCpuMs: round2(treeUserCpuMs + treeKernelCpuMs),
    rendererPid: renderer ? renderer.pid : null,
    rendererUserCpuMs: renderer ? renderer.userCpuMs : null,
    rendererKernelCpuMs: renderer ? renderer.kernelCpuMs : null,
    rendererCpuMs: renderer ? renderer.cpuMs : null,
    rendererPrivateMiB: renderer ? renderer.privateMiB : null,
    rendererWorkingSetMiB: renderer ? renderer.workingSetMiB : null,
    rendererCandidateCount: rendererCandidates.length,
    rendererCandidates,
  };
}

/**
 * Normalizes CDP Performance.getMetrics output into millisecond CPU durations and MiB heap metrics.
 * `ProcessTime` is the cumulative OS CPU time of the attached page's renderer process.
 */
export function extractCdpPerfMetrics(metricsArray) {
  const map = Object.fromEntries(metricsArray.map((m) => [m.name, m.value]));
  const secToMs = (val) => (typeof val === 'number' && Number.isFinite(val) ? round2(val * 1000) : null);
  const bytesToMiB = (val) => (typeof val === 'number' && Number.isFinite(val) ? round2(val / MIB) : null);

  return {
    processTimeMs: secToMs(map.ProcessTime),
    threadTimeMs: secToMs(map.ThreadTime),
    taskDurationMs: secToMs(map.TaskDuration),
    scriptDurationMs: secToMs(map.ScriptDuration),
    recalcStyleDurationMs: secToMs(map.RecalcStyleDuration),
    layoutDurationMs: secToMs(map.LayoutDuration),
    jsHeapUsedMiB: bytesToMiB(map.JSHeapUsedSize),
    jsHeapTotalMiB: bytesToMiB(map.JSHeapTotalSize),
    nodes: map.Nodes ?? null,
    documents: map.Documents ?? null,
    layoutObjects: map.LayoutObjects ?? null,
    jsEventListeners: map.JSEventListeners ?? null,
    detachedScriptStates: map.DetachedScriptStates ?? null,
  };
}

/**
 * Explicitly distinguishes cumulative observers created (exported by production
 * `shadowFilterStats.observerCount`, monotonic and never decremented) from expected
 * currently connected observed scopes.
 */
export function formatObserverAccounting(filterStats, activeLayoutCount) {
  if (!filterStats) {
    return {
      filterInstalled: false,
      cumulativeObserversCreated: 0,
      expectedActiveConnectedObservers: 0,
      activeObserversDirectlyExported: false,
      fieldSemantics:
        'MSN filter paused / not injected (shadowFilterStats === null); 0 extension observers created.',
      filterCounters: null,
    };
  }
  return {
    filterInstalled: true,
    cumulativeObserversCreated: filterStats.observerCount,
    // 3 persistent observers (topObs on documentElement, shared attrObs, shared shadowObs)
    // + 3 upper chain containers (entry-point, waterfall-view-feed, cs-super-container)
    // + 1 observer per currently connected cs-responsive-feed-layout
    expectedActiveConnectedObservers: 3 + 3 + activeLayoutCount,
    activeObserversDirectlyExported: false,
    observedScopesCappedLength: Array.isArray(filterStats.observedScopes) ? filterStats.observedScopes.length : 0,
    fieldSemantics:
      'production shadowFilterStats.observerCount is strictly CUMULATIVE observers created (monotonic, never decremented when layouts are removed). Active live MutationObserver count is verified separately via post-idle diagnostic V8 HeapSnapshot.',
    filterCounters: {
      observerCountCumulative: filterStats.observerCount,
      callbackCount: filterStats.callbackCount,
      mutationsProcessed: filterStats.mutationsProcessed,
      nodesProcessed: filterStats.nodesProcessed,
      cardsEvaluated: filterStats.cardsEvaluated,
      cardsHidden: filterStats.cardsHidden,
      cardsRestored: filterStats.cardsRestored,
      attachShadowHits: filterStats.attachShadowHits,
    },
  };
}

function diffNum(a, b) {
  if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) {
    return null;
  }
  return round2(b - a);
}

/**
 * Computes exact CPU, memory, DOM, card-change, and filter-counter deltas between two checkpoints.
 */
export function computeIntervalMetrics(fromCp, toCp) {
  const wallDurationSec = round2((toCp.elapsedWallMs - fromCp.elapsedWallMs) / 1000);
  const cardChangesDelta = toCp.ops.totalCardChanges - fromCp.ops.totalCardChanges;
  const appendsDelta = toCp.ops.appends - fromCp.ops.appends;
  const removalsDelta = toCp.ops.removals - fromCp.ops.removals;
  const recyclesDelta =
    toCp.ops.recyclesPromotedToNormal +
    toCp.ops.recyclesNormalToPromoted -
    (fromCp.ops.recyclesPromotedToNormal + fromCp.ops.recyclesNormalToPromoted);
  const movesDelta =
    toCp.ops.movesOutOfChain +
    toCp.ops.movesBackToChain -
    (fromCp.ops.movesOutOfChain + fromCp.ops.movesBackToChain);

  const cdpRendererCpuDeltaMs = diffNum(fromCp.cdp.processTimeMs, toCp.cdp.processTimeMs);
  const osRendererCpuDeltaMs = diffNum(fromCp.os.rendererCpuMs, toCp.os.rendererCpuMs);
  const osTreeCpuDeltaMs = diffNum(fromCp.os.treeCpuMs, toCp.os.treeCpuMs);
  const taskDurationDeltaMs = diffNum(fromCp.cdp.taskDurationMs, toCp.cdp.taskDurationMs);
  const scriptDurationDeltaMs = diffNum(fromCp.cdp.scriptDurationMs, toCp.cdp.scriptDurationMs);
  const recalcStyleDeltaMs = diffNum(fromCp.cdp.recalcStyleDurationMs, toCp.cdp.recalcStyleDurationMs);
  const layoutDeltaMs = diffNum(fromCp.cdp.layoutDurationMs, toCp.cdp.layoutDurationMs);

  const per1k = (ms) =>
    cardChangesDelta > 0 && typeof ms === 'number' ? round2((ms / cardChangesDelta) * 1000) : null;

  const fromFc = fromCp.observers.filterCounters;
  const toFc = toCp.observers.filterCounters;
  const filterDelta =
    fromFc && toFc
      ? {
          cumulativeObserversCreatedDelta: toFc.observerCountCumulative - fromFc.observerCountCumulative,
          callbackCountDelta: toFc.callbackCount - fromFc.callbackCount,
          mutationsProcessedDelta: toFc.mutationsProcessed - fromFc.mutationsProcessed,
          nodesProcessedDelta: toFc.nodesProcessed - fromFc.nodesProcessed,
          cardsEvaluatedDelta: toFc.cardsEvaluated - fromFc.cardsEvaluated,
          cardsHiddenDelta: toFc.cardsHidden - fromFc.cardsHidden,
          cardsRestoredDelta: toFc.cardsRestored - fromFc.cardsRestored,
          attachShadowHitsDelta: toFc.attachShadowHits - fromFc.attachShadowHits,
        }
      : null;

  return {
    from: fromCp.name,
    to: toCp.name,
    wallDurationSec,
    cardChangesDelta,
    breakdown: {
      appends: appendsDelta,
      removals: removalsDelta,
      recycles: recyclesDelta,
      moves: movesDelta,
    },
    cpu: {
      rendererProcessCpuDeltaMs: cdpRendererCpuDeltaMs,
      osRendererCpuDeltaMs,
      osTreeCpuDeltaMs,
      taskDurationDeltaMs,
      scriptDurationDeltaMs,
      recalcStyleDeltaMs,
      layoutDeltaMs,
      cpuMsPer1000CardChanges: per1k(cdpRendererCpuDeltaMs),
      osRendererCpuMsPer1000CardChanges: per1k(osRendererCpuDeltaMs),
      taskMsPer1000CardChanges: per1k(taskDurationDeltaMs),
      scriptMsPer1000CardChanges: per1k(scriptDurationDeltaMs),
    },
    memory: {
      jsHeapUsedDeltaMiB: diffNum(fromCp.cdp.jsHeapUsedMiB, toCp.cdp.jsHeapUsedMiB),
      jsHeapTotalDeltaMiB: diffNum(fromCp.cdp.jsHeapTotalMiB, toCp.cdp.jsHeapTotalMiB),
      nodesDelta: diffNum(fromCp.cdp.nodes, toCp.cdp.nodes),
      layoutObjectsDelta: diffNum(fromCp.cdp.layoutObjects, toCp.cdp.layoutObjects),
      jsEventListenersDelta: diffNum(fromCp.cdp.jsEventListeners, toCp.cdp.jsEventListeners),
      rendererPrivateDeltaMiB: diffNum(fromCp.os.rendererPrivateMiB, toCp.os.rendererPrivateMiB),
      treePrivateDeltaMiB: diffNum(fromCp.os.treePrivateMiB, toCp.os.treePrivateMiB),
      treeWorkingSetDeltaMiB: diffNum(fromCp.os.treeWorkingSetMiB, toCp.os.treeWorkingSetMiB),
    },
    filterDelta,
  };
}

/**
 * Ordinary least-squares slope of y vs x (units: y-unit per x-unit).
 */
export function linearSlope(xs, ys) {
  if (!Array.isArray(xs) || !Array.isArray(ys) || xs.length !== ys.length || xs.length < 2) {
    return null;
  }
  const n = xs.length;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i += 1) {
    if (!Number.isFinite(xs[i]) || !Number.isFinite(ys[i])) return null;
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - meanX;
    num += dx * (ys[i] - meanY);
    den += dx * dx;
  }
  if (den === 0) return null;
  return round2(num / den);
}

export function countHeapNodesByTypeAndName(snapshot, targets) {
  const meta = snapshot.snapshot.meta;
  const nodeFields = meta.node_fields;
  const nodeTypes = meta.node_types[nodeFields.indexOf('type')];
  const nodeFieldCount = nodeFields.length;
  const nodeTypeOff = nodeFields.indexOf('type');
  const nodeNameOff = nodeFields.indexOf('name');
  const nodes = snapshot.nodes;
  const strings = snapshot.strings;
  const nodeCount = snapshot.snapshot.node_count;

  const targetKeys = new Set(targets.map((t) => `${t.type}:${t.name}`));
  const counts = {};
  for (const k of targetKeys) counts[k] = 0;

  for (let i = 0; i < nodeCount; i += 1) {
    const base = i * nodeFieldCount;
    const key = `${nodeTypes[nodes[base + nodeTypeOff]]}:${strings[nodes[base + nodeNameOff]]}`;
    if (targetKeys.has(key)) {
      counts[key] += 1;
    }
  }
  return counts;
}

/**
 * Summarizes a single soak run across its checkpoints.
 */
export function summarizeSingleRun(run) {
  const byName = Object.fromEntries(run.checkpoints.map((cp) => [cp.name, cp]));
  const start = byName.start;
  const scrollEnd = byName.scroll_end;
  const idleEnd = byName.idle_end;

  const scrollStageNames = run.checkpoints
    .map((cp) => cp.name)
    .filter((name) => name === 'start' || name.startsWith('scroll_'));

  const scrollSegments = [];
  for (let i = 1; i < scrollStageNames.length; i += 1) {
    scrollSegments.push(computeIntervalMetrics(byName[scrollStageNames[i - 1]], byName[scrollStageNames[i]]));
  }

  const scrollTotal = computeIntervalMetrics(start, scrollEnd);
  const idleTotal = computeIntervalMetrics(scrollEnd, idleEnd);
  const endToEndSteady = computeIntervalMetrics(start, idleEnd);

  // Trend slopes across steady-state scroll checkpoints (x in minutes since `start`)
  const xsMin = scrollStageNames.map((n) => (byName[n].elapsedWallMs - start.elapsedWallMs) / 60000);
  const heapSlopeMiBPerMin = linearSlope(xsMin, scrollStageNames.map((n) => byName[n].cdp.jsHeapUsedMiB));
  const nodesSlopePerMin = linearSlope(xsMin, scrollStageNames.map((n) => byName[n].cdp.nodes));
  const rendererPrivSlopeMiBPerMin = linearSlope(xsMin, scrollStageNames.map((n) => byName[n].os.rendererPrivateMiB));

  const segCpuRates = scrollSegments
    .map((s) => s.cpu.cpuMsPer1000CardChanges)
    .filter((v) => typeof v === 'number');
  const firstSegCpuPer1k = segCpuRates.length > 0 ? segCpuRates[0] : null;
  const lastSegCpuPer1k = segCpuRates.length > 0 ? segCpuRates[segCpuRates.length - 1] : null;
  const lateMinusEarlyCpuPer1k =
    firstSegCpuPer1k !== null && lastSegCpuPer1k !== null ? round2(lastSegCpuPer1k - firstSegCpuPer1k) : null;

  return {
    pairIndex: run.pairIndex,
    group: run.group,
    totalWallSec: round2(idleEnd.elapsedWallMs / 1000),
    rendererPidStable: run.checkpoints.every((cp) => cp.os.rendererPid === start.os.rendererPid),
    allCheckpointsVerified: run.checkpoints.every((cp) => cp.verification.ok),
    activeFeedCardsRange: [
      Math.min(...scrollStageNames.map((n) => byName[n].verification.activeFeedCards)),
      Math.max(...scrollStageNames.map((n) => byName[n].verification.activeFeedCards)),
    ],
    totalConnectedCardsRange: [
      Math.min(...scrollStageNames.map((n) => byName[n].verification.totalConnectedCards)),
      Math.max(...scrollStageNames.map((n) => byName[n].verification.totalConnectedCards)),
    ],
    scrollTotal,
    scrollSegments,
    idleTotal,
    endToEndSteady,
    steadyTrends: {
      heapSlopeMiBPerMin,
      nodesSlopePerMin,
      rendererPrivateSlopeMiBPerMin: rendererPrivSlopeMiBPerMin,
      firstSegCpuPer1k,
      lastSegCpuPer1k,
      lateMinusEarlyCpuPer1k,
    },
    diagnosticPostGc: run.diagnostic
      ? {
          jsHeapUsedPostGcMiB: run.diagnostic.postGcCdp.jsHeapUsedMiB,
          jsHeapDeltaVsStartPostGcMiB: diffNum(start.cdp.jsHeapUsedMiB, run.diagnostic.postGcCdp.jsHeapUsedMiB),
          jsHeapDeltaVsIdleEndPostGcMiB: diffNum(idleEnd.cdp.jsHeapUsedMiB, run.diagnostic.postGcCdp.jsHeapUsedMiB),
          nodesPostGc: run.diagnostic.postGcCdp.nodes,
          nodesDeltaVsStartPostGc: diffNum(start.cdp.nodes, run.diagnostic.postGcCdp.nodes),
          rendererPrivatePostGcMiB: run.diagnostic.postGcOs.rendererPrivateMiB,
          rendererPrivateDeltaVsStartPostGcMiB: diffNum(
            start.os.rendererPrivateMiB,
            run.diagnostic.postGcOs.rendererPrivateMiB,
          ),
          weakProbesAliveNodes: run.diagnostic.weakProbes.aliveNodes,
          weakProbesAliveSentinels: run.diagnostic.weakProbes.aliveSentinels,
          weakProbesSampled: run.diagnostic.weakProbes.sampledProbes,
          liveNativeMutationObserversInHeap:
            run.diagnostic.heapSnapshot?.nativeCounts?.['native:MutationObserver'] ?? null,
          liveNativeMutationObserverRegistrationsInHeap:
            run.diagnostic.heapSnapshot?.nativeCounts?.['native:MutationObserverRegistration'] ?? null,
          retainedPromotedSentinelsInV8Heap:
            run.diagnostic.heapSnapshot?.targets?.RemovedPromotedCardSentinel?.count ?? null,
          retainedNormalSentinelsInV8Heap:
            run.diagnostic.heapSnapshot?.targets?.RemovedNormalCardSentinel?.count ?? null,
          retainedLayoutSentinelsInV8Heap:
            run.diagnostic.heapSnapshot?.targets?.RemovedLayoutSentinel?.count ?? null,
        }
      : null,
  };
}

/**
 * Aggregates all interleaved pairs into group summaries and paired Enabled - Paused deltas.
 */
export function aggregateExperiment(runs) {
  const summaries = runs.map(summarizeSingleRun);
  const byGroup = {
    paused: summaries.filter((s) => s.group === 'paused').sort((a, b) => a.pairIndex - b.pairIndex),
    enabled: summaries.filter((s) => s.group === 'enabled').sort((a, b) => a.pairIndex - b.pairIndex),
  };

  const summarizeGroup = (list) => ({
    runs: list.length,
    totalWallSec: summarizeMetric(list.map((s) => s.totalWallSec)),
    scrollCardChanges: summarizeMetric(list.map((s) => s.scrollTotal.cardChangesDelta)),
    scrollRendererCpuMs: summarizeMetric(list.map((s) => s.scrollTotal.cpu.rendererProcessCpuDeltaMs)),
    scrollOsRendererCpuMs: summarizeMetric(list.map((s) => s.scrollTotal.cpu.osRendererCpuDeltaMs)),
    scrollTaskDurationMs: summarizeMetric(list.map((s) => s.scrollTotal.cpu.taskDurationDeltaMs)),
    scrollScriptDurationMs: summarizeMetric(list.map((s) => s.scrollTotal.cpu.scriptDurationDeltaMs)),
    cpuMsPer1000CardChanges: summarizeMetric(list.map((s) => s.scrollTotal.cpu.cpuMsPer1000CardChanges)),
    osRendererCpuMsPer1000CardChanges: summarizeMetric(
      list.map((s) => s.scrollTotal.cpu.osRendererCpuMsPer1000CardChanges),
    ),
    taskMsPer1000CardChanges: summarizeMetric(list.map((s) => s.scrollTotal.cpu.taskMsPer1000CardChanges)),
    scriptMsPer1000CardChanges: summarizeMetric(list.map((s) => s.scrollTotal.cpu.scriptMsPer1000CardChanges)),
    lateMinusEarlyCpuPer1k: summarizeMetric(list.map((s) => s.steadyTrends.lateMinusEarlyCpuPer1k)),
    scrollJsHeapDeltaMiB: summarizeMetric(list.map((s) => s.scrollTotal.memory.jsHeapUsedDeltaMiB)),
    scrollNodesDelta: summarizeMetric(list.map((s) => s.scrollTotal.memory.nodesDelta)),
    scrollRendererPrivateDeltaMiB: summarizeMetric(list.map((s) => s.scrollTotal.memory.rendererPrivateDeltaMiB)),
    heapSlopeMiBPerMin: summarizeMetric(list.map((s) => s.steadyTrends.heapSlopeMiBPerMin)),
    nodesSlopePerMin: summarizeMetric(list.map((s) => s.steadyTrends.nodesSlopePerMin)),
    idleRendererCpuMs: summarizeMetric(list.map((s) => s.idleTotal.cpu.rendererProcessCpuDeltaMs)),
    idleTaskDurationMs: summarizeMetric(list.map((s) => s.idleTotal.cpu.taskDurationDeltaMs)),
    idleScriptDurationMs: summarizeMetric(list.map((s) => s.idleTotal.cpu.scriptDurationDeltaMs)),
    idleJsHeapDeltaVsScrollEndMiB: summarizeMetric(list.map((s) => s.idleTotal.memory.jsHeapUsedDeltaMiB)),
    idleJsHeapDeltaVsStartMiB: summarizeMetric(list.map((s) => s.endToEndSteady.memory.jsHeapUsedDeltaMiB)),
    idleNodesDeltaVsScrollEnd: summarizeMetric(list.map((s) => s.idleTotal.memory.nodesDelta)),
    idleNodesDeltaVsStart: summarizeMetric(list.map((s) => s.endToEndSteady.memory.nodesDelta)),
    idleRendererPrivateDeltaVsScrollEndMiB: summarizeMetric(
      list.map((s) => s.idleTotal.memory.rendererPrivateDeltaMiB),
    ),
    idleRendererPrivateDeltaVsStartMiB: summarizeMetric(
      list.map((s) => s.endToEndSteady.memory.rendererPrivateDeltaMiB),
    ),
    diagnosticPostGcJsHeapDeltaVsStartMiB: list.every((s) => s.diagnosticPostGc)
      ? summarizeMetric(list.map((s) => s.diagnosticPostGc.jsHeapDeltaVsStartPostGcMiB))
      : null,
    diagnosticPostGcNodesDeltaVsStart: list.every((s) => s.diagnosticPostGc)
      ? summarizeMetric(list.map((s) => s.diagnosticPostGc.nodesDeltaVsStartPostGc))
      : null,
    diagnosticWeakProbesAliveNodes: list.map((s) => s.diagnosticPostGc?.weakProbesAliveNodes ?? null),
    diagnosticLiveNativeMutationObserversInHeap: list.map(
      (s) => s.diagnosticPostGc?.liveNativeMutationObserversInHeap ?? null,
    ),
    diagnosticLiveNativeMutationObserverRegistrationsInHeap: list.map(
      (s) => s.diagnosticPostGc?.liveNativeMutationObserverRegistrationsInHeap ?? null,
    ),
  });

  const pairedDeltas = [];
  for (let i = 0; i < Math.min(byGroup.paused.length, byGroup.enabled.length); i += 1) {
    const p = byGroup.paused[i];
    const e = byGroup.enabled[i];
    pairedDeltas.push({
      pairIndex: e.pairIndex,
      cpuMsPer1000CardChangesDelta: diffNum(
        p.scrollTotal.cpu.cpuMsPer1000CardChanges,
        e.scrollTotal.cpu.cpuMsPer1000CardChanges,
      ),
      osRendererCpuMsPer1000CardChangesDelta: diffNum(
        p.scrollTotal.cpu.osRendererCpuMsPer1000CardChanges,
        e.scrollTotal.cpu.osRendererCpuMsPer1000CardChanges,
      ),
      taskMsPer1000CardChangesDelta: diffNum(
        p.scrollTotal.cpu.taskMsPer1000CardChanges,
        e.scrollTotal.cpu.taskMsPer1000CardChanges,
      ),
      scriptMsPer1000CardChangesDelta: diffNum(
        p.scrollTotal.cpu.scriptMsPer1000CardChanges,
        e.scrollTotal.cpu.scriptMsPer1000CardChanges,
      ),
      scrollRendererCpuDeltaMs: diffNum(
        p.scrollTotal.cpu.rendererProcessCpuDeltaMs,
        e.scrollTotal.cpu.rendererProcessCpuDeltaMs,
      ),
      idleRendererCpuDeltaMs: diffNum(
        p.idleTotal.cpu.rendererProcessCpuDeltaMs,
        e.idleTotal.cpu.rendererProcessCpuDeltaMs,
      ),
      idleJsHeapDeltaVsStartMiB: diffNum(
        p.endToEndSteady.memory.jsHeapUsedDeltaMiB,
        e.endToEndSteady.memory.jsHeapUsedDeltaMiB,
      ),
      idleNodesDeltaVsStart: diffNum(
        p.endToEndSteady.memory.nodesDelta,
        e.endToEndSteady.memory.nodesDelta,
      ),
      idleRendererPrivateDeltaVsStartMiB: diffNum(
        p.endToEndSteady.memory.rendererPrivateDeltaMiB,
        e.endToEndSteady.memory.rendererPrivateDeltaMiB,
      ),
    });
  }

  return {
    paused: summarizeGroup(byGroup.paused),
    enabled: summarizeGroup(byGroup.enabled),
    pairedDeltas,
    pairedDeltaMedians: {
      cpuMsPer1000CardChangesDelta: summarizeMetric(pairedDeltas.map((d) => d.cpuMsPer1000CardChangesDelta)),
      osRendererCpuMsPer1000CardChangesDelta: summarizeMetric(
        pairedDeltas.map((d) => d.osRendererCpuMsPer1000CardChangesDelta),
      ),
      taskMsPer1000CardChangesDelta: summarizeMetric(pairedDeltas.map((d) => d.taskMsPer1000CardChangesDelta)),
      scriptMsPer1000CardChangesDelta: summarizeMetric(pairedDeltas.map((d) => d.scriptMsPer1000CardChangesDelta)),
      scrollRendererCpuDeltaMs: summarizeMetric(pairedDeltas.map((d) => d.scrollRendererCpuDeltaMs)),
      idleRendererCpuDeltaMs: summarizeMetric(pairedDeltas.map((d) => d.idleRendererCpuDeltaMs)),
      idleJsHeapDeltaVsStartMiB: summarizeMetric(pairedDeltas.map((d) => d.idleJsHeapDeltaVsStartMiB)),
      idleNodesDeltaVsStart: summarizeMetric(pairedDeltas.map((d) => d.idleNodesDeltaVsStart)),
      idleRendererPrivateDeltaVsStartMiB: summarizeMetric(
        pairedDeltas.map((d) => d.idleRendererPrivateDeltaVsStartMiB),
      ),
    },
    runSummaries: summaries,
  };
}

/**
 * Builds the report title from the extension manifest actually under test
 * ({name, version} as read from <extensionDir>/manifest.json). The product name and
 * version are never hardcoded: if either is unavailable the parenthetical is omitted.
 */
export function formatReportTitle(extension) {
  const name = typeof extension?.name === 'string' ? extension.name.trim() : '';
  const version = typeof extension?.version === 'string' ? extension.version.trim() : '';
  const suffix = name && version ? ` (${name} ${version})` : '';
  return `=== MSN Feed Long-Duration Soak Performance Report${suffix} ===`;
}

/**
 * Formats a concise human-readable report suitable for saving alongside JSON evidence.
 */
export function formatTextReport(report) {
  const lines = [];
  lines.push(formatReportTitle(report.config.extension));
  lines.push(`Started  : ${report.startedAt}`);
  lines.push(`Finished : ${report.finishedAt}`);
  lines.push(`Browser  : ${report.browserVersion?.product || 'unknown'} (${report.config.browser})`);
  lines.push(`Extension: ${report.config.extensionDir}`);
  lines.push(
    `Schedule : ${report.config.pairs} interleaved pairs (${report.config.executionOrder.join(' -> ')})`,
  );
  lines.push(
    `Workload : seed=${report.config.seed}, maxDynamicBands=${report.config.maxDynamicBands} ` +
      `(steady cap=${6 + report.config.maxDynamicBands * 6} feed + 2 non-feed = ${8 + report.config.maxDynamicBands * 6} connected cards), ` +
      `${report.config.segments}x${report.config.ticksPerSegment} ticks @ ${report.config.tickIntervalMs}ms + ${report.config.idleSec}s idle`,
  );
  lines.push('');

  const agg = report.summary;
  lines.push('--- Group Summary (Medians [min..max] across pairs) ---');
  const fmt = (m, unit = '') => `${m.median}${unit} [${m.min}..${m.max}] (raw: ${m.raw.join(', ')})`;
  for (const g of ['paused', 'enabled']) {
    const s = agg[g];
    lines.push(`[${g.toUpperCase()}]`);
    lines.push(`  Wall duration (s)                 : ${fmt(s.totalWallSec, 's')}`);
    lines.push(`  Scroll card changes               : ${fmt(s.scrollCardChanges)}`);
    lines.push(`  Scroll renderer CPU (CDP, ms)     : ${fmt(s.scrollRendererCpuMs, 'ms')}`);
    lines.push(`  Scroll renderer CPU (OS, ms)      : ${fmt(s.scrollOsRendererCpuMs, 'ms')}`);
    lines.push(`  CPU / 1k card changes (CDP, ms)   : ${fmt(s.cpuMsPer1000CardChanges, 'ms')}`);
    lines.push(`  CPU / 1k card changes (OS, ms)    : ${fmt(s.osRendererCpuMsPer1000CardChanges, 'ms')}`);
    lines.push(`  Task / 1k card changes (ms)       : ${fmt(s.taskMsPer1000CardChanges, 'ms')}`);
    lines.push(`  Script / 1k card changes (ms)     : ${fmt(s.scriptMsPer1000CardChanges, 'ms')}`);
    lines.push(`  Late - Early seg CPU/1k (ms)      : ${fmt(s.lateMinusEarlyCpuPer1k, 'ms')}`);
    lines.push(`  Scroll JS Heap delta (MiB)        : ${fmt(s.scrollJsHeapDeltaMiB, ' MiB')}`);
    lines.push(`  Scroll DOM Nodes delta            : ${fmt(s.scrollNodesDelta)}`);
    lines.push(`  Scroll Renderer Priv delta (MiB)  : ${fmt(s.scrollRendererPrivateDeltaMiB, ' MiB')}`);
    lines.push(`  Idle (post-scroll) CPU (CDP, ms)  : ${fmt(s.idleRendererCpuMs, 'ms')}`);
    lines.push(`  Idle JS Heap vs scroll_end (MiB)  : ${fmt(s.idleJsHeapDeltaVsScrollEndMiB, ' MiB')}`);
    lines.push(`  Idle JS Heap vs start (MiB)       : ${fmt(s.idleJsHeapDeltaVsStartMiB, ' MiB')}`);
    lines.push(`  Idle DOM Nodes vs start           : ${fmt(s.idleNodesDeltaVsStart)}`);
    lines.push(`  Idle Renderer Priv vs start (MiB) : ${fmt(s.idleRendererPrivateDeltaVsStartMiB, ' MiB')}`);
  }
  lines.push('');

  lines.push('--- Paired Deltas (Enabled - Paused) ---');
  const pm = agg.pairedDeltaMedians;
  lines.push(`  CPU / 1k card changes (CDP, ms)   : ${fmt(pm.cpuMsPer1000CardChangesDelta, 'ms')}`);
  lines.push(`  CPU / 1k card changes (OS, ms)    : ${fmt(pm.osRendererCpuMsPer1000CardChangesDelta, 'ms')}`);
  lines.push(`  Task / 1k card changes (ms)       : ${fmt(pm.taskMsPer1000CardChangesDelta, 'ms')}`);
  lines.push(`  Script / 1k card changes (ms)     : ${fmt(pm.scriptMsPer1000CardChangesDelta, 'ms')}`);
  lines.push(`  Idle renderer CPU delta (ms)      : ${fmt(pm.idleRendererCpuDeltaMs, 'ms')}`);
  lines.push(`  Idle JS Heap vs start delta (MiB) : ${fmt(pm.idleJsHeapDeltaVsStartMiB, ' MiB')}`);
  lines.push(`  Idle DOM Nodes vs start delta     : ${fmt(pm.idleNodesDeltaVsStart)}`);
  lines.push(`  Idle Renderer Priv vs start (MiB) : ${fmt(pm.idleRendererPrivateDeltaVsStartMiB, ' MiB')}`);
  lines.push('');

  lines.push('--- Per-Checkpoint Natural Data (No Forced GC) ---');
  for (const run of report.runs) {
    lines.push(`Run pair=${run.pairIndex} group=${run.group} (rendererPid=${run.checkpoints[0]?.os?.rendererPid})`);
    lines.push(
      '  stage       | wall_s | feed/tot | changes | cdpCpuMs | osCpuMs | heapMiB | nodes | privMiB | cumObs | callbacks | evals | ok',
    );
    for (const cp of run.checkpoints) {
      const fc = cp.observers.filterCounters;
      const row = [
        cp.name.padEnd(11),
        String(round2(cp.elapsedWallMs / 1000)).padStart(6),
        `${cp.verification.activeFeedCards}/${cp.verification.totalConnectedCards}`.padStart(8),
        String(cp.ops.totalCardChanges).padStart(7),
        String(cp.cdp.processTimeMs).padStart(8),
        String(cp.os.rendererCpuMs ?? 'n/a').padStart(7),
        String(cp.cdp.jsHeapUsedMiB).padStart(7),
        String(cp.cdp.nodes).padStart(5),
        String(cp.os.rendererPrivateMiB ?? 'n/a').padStart(7),
        String(cp.observers.cumulativeObserversCreated).padStart(6),
        String(fc ? fc.callbackCount : 0).padStart(9),
        String(fc ? fc.cardsEvaluated : 0).padStart(5),
        String(cp.verification.ok),
      ].join(' | ');
      lines.push(`  ${row}`);
    }
    if (run.diagnostic) {
      const d = run.diagnostic;
      lines.push(
        `  [DIAGNOSTIC POST-GC] heap=${d.postGcCdp.jsHeapUsedMiB}MiB nodes=${d.postGcCdp.nodes} ` +
          `priv=${d.postGcOs.rendererPrivateMiB}MiB weakAlive=${d.weakProbes.aliveNodes}/${d.weakProbes.sampledProbes} ` +
          `nativeMO=${d.heapSnapshot?.nativeCounts?.['native:MutationObserver'] ?? 'n/a'} ` +
          `nativeMOReg=${d.heapSnapshot?.nativeCounts?.['native:MutationObserverRegistration'] ?? 'n/a'} ` +
          `retainedSentinels(P/N/L)=${d.heapSnapshot?.targets?.RemovedPromotedCardSentinel?.count ?? 'n/a'}/` +
          `${d.heapSnapshot?.targets?.RemovedNormalCardSentinel?.count ?? 'n/a'}/` +
          `${d.heapSnapshot?.targets?.RemovedLayoutSentinel?.count ?? 'n/a'}`,
      );
    }
  }
  lines.push('');
  lines.push(
    'Observer Field Note: shadowFilterStats.observerCount (shown as cumObs) is the cumulative number of observers created ' +
      '(monotonic, never decremented when layouts are removed). Active live MutationObserver count is measured ' +
      'separately via post-idle diagnostic V8 HeapSnapshot.',
  );
  return lines.join('\n');
}
