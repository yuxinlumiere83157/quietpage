import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Walks descendants of rootPid from a flat process snapshot while rejecting
 * Windows PID-reuse false positives (an older process whose exited parent
 * happened to share the newly spawned browser PID).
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
 * Samples Windows memory metrics for the entire browser process tree belonging to a run.
 *
 * Process scope:
 *   All processes reachable by ParentProcessId from rootPid (browser + renderer + network/utility + gpu),
 *   filtering out stale PID-reuse collisions via CreationDate >= parent CreationDate.
 *
 * Counters (from Win32_Process in a single CIM query):
 *   - WorkingSetSize   (bytes -> MiB)
 *   - PrivatePageCount (bytes -> MiB, private committed memory / Private Bytes)
 */
export async function sampleWindowsProcessTreeMemory(rootPid) {
  const psScript = [
    `$rootPid = ${Number(rootPid)}`,
    `$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize, PrivatePageCount, CreationDate`,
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
    `  [PSCustomObject]@{`,
    `    pid = [int]$_.ProcessId`,
    `    parentPid = [int]$_.ParentProcessId`,
    `    name = $_.Name`,
    `    creationTimeMs = $createdMs`,
    `    workingSetBytes = [double]$_.WorkingSetSize`,
    `    privateBytes = [double]$_.PrivatePageCount`,
    `  }`,
    `})`,
    `$items | ConvertTo-Json -Compress`,
  ].join('\n');

  const {stdout} = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    {timeout: 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024},
  );

  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error(`No browser processes found for rootPid=${rootPid}`);
  }
  const parsed = JSON.parse(trimmed);
  const rawProcs = Array.isArray(parsed) ? parsed : [parsed];
  const procs = selectProcessTree(rawProcs, rootPid);
  if (procs.length === 0) {
    throw new Error(`Empty process list for rootPid=${rootPid}`);
  }

  let totalWorkingSetBytes = 0;
  let totalPrivateBytes = 0;
  for (const p of procs) {
    totalWorkingSetBytes += Number(p.workingSetBytes) || 0;
    totalPrivateBytes += Number(p.privateBytes) || 0;
  }

  const MiB = 1024 * 1024;
  return {
    processCount: procs.length,
    workingSetMiB: totalWorkingSetBytes / MiB,
    privateMiB: totalPrivateBytes / MiB,
    processes: procs.map((p) => ({
      pid: p.pid,
      name: p.name,
      workingSetMiB: Math.round((p.workingSetBytes / MiB) * 100) / 100,
      privateMiB: Math.round((p.privateBytes / MiB) * 100) / 100,
    })),
  };
}

export async function killProcessTreeWindows(pid) {
  try {
    await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      timeout: 10000,
      windowsHide: true,
    });
  } catch {
    // Process may already have exited cleanly
  }
}
