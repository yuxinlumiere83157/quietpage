import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { copyFile, lstat, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { findList, rawFileUrl, readLock } from './lists-lock.mjs';

// The pinned versions live in lists.lock.json (see scripts/lists-lock.mjs).
export const LISTS_LOCK = readLock();
const ANTI_AD_LIST = findList(LISTS_LOCK, 'anti-ad');
const EASYLIST_LIST = findList(LISTS_LOCK, 'easylist');
if (ANTI_AD_LIST.files.length !== 1) throw new Error('lists.lock.json: anti-ad must pin exactly one file');

export const ANTI_AD = Object.freeze({
  url: rawFileUrl(ANTI_AD_LIST, ANTI_AD_LIST.files[0].path),
  sha256: ANTI_AD_LIST.files[0].sha256,
});

export const EASYLIST_LIVE_URL = EASYLIST_LIST.source;
export const EASYLIST_COMMIT = EASYLIST_LIST.commit;
export const EASYLIST_PARTS = Object.freeze(
  EASYLIST_LIST.files.map(file => Object.freeze([file.path, file.sha256])),
);

function printUsage(log = console.log) {
  log(`Usage: node scripts/restore-domains.mjs [options]

Download the block lists pinned in lists.lock.json, verify their SHA-256 and
deliver them together into the target directory (domains.txt, easylist.txt, ...).

Options:
  --live-easylist   Download live EasyList from ${EASYLIST_LIVE_URL}
  --out-dir <dir>   Target directory (default: repository root)
  -h, --help        Show this help`);
}

function requestBytes(url, redirectsLeft = 5) {
  return new Promise((resolvePromise, reject) => {
    const req = https.get(
      url,
      { headers: { 'User-Agent': 'quietpage-restore/1.0', 'Accept-Encoding': 'identity' }, timeout: 60000 },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          if (redirectsLeft <= 0) return reject(new Error('Too many redirects: ' + url));
          return resolvePromise(requestBytes(new URL(res.headers.location, url).href, redirectsLeft - 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(Object.assign(new Error(`Download failed (${res.statusCode}): ${url}`), { statusCode: res.statusCode }));
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolvePromise(Buffer.concat(chunks)));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('Download timed out: ' + url)));
    req.on('error', reject);
  });
}

/** Downloads `url`, trying again after network errors and answers such as 429 or 503. */
export async function downloadBytes(url, { attempts = 4, delayMs = 2000, request = requestBytes } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request(url);
    } catch (error) {
      const permanent = error.statusCode !== undefined && error.statusCode !== 429 && error.statusCode < 500;
      if (permanent || attempt >= attempts) throw error;
      await delay(delayMs * 2 ** (attempt - 1));
    }
  }
}

export function verifySha256(bytes, expected, label) {
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== expected) {
    throw new Error(`Snapshot digest mismatch for ${label}: ${digest}`);
  }
  return digest;
}

function toBuffer(value, label) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  throw new TypeError(`Expected Buffer, Uint8Array, or string for ${label}`);
}

/** Adblock Plus header and part markers for a list assembled from several files. */
function assembleParts(title, source, commit, parts) {
  return (
    `[Adblock Plus 2.0]\n! Title: ${title}\n! Source: ${source}\n! Commit: ${commit}\n` +
    parts.map(({ marker, bytes }) => `! *** ${marker} ***\n` + bytes.toString('utf8')).join('\n')
  );
}

async function fetchVerified(fetchBytes, url, sha256, label) {
  const bytes = toBuffer(await fetchBytes(url), label);
  verifySha256(bytes, sha256, label);
  return bytes;
}

async function fetchLiveEasyList(fetchBytes, url) {
  const liveBytes = toBuffer(await fetchBytes(url), url);
  if (!liveBytes.toString('utf8').startsWith('[Adblock Plus')) {
    throw new Error('Unexpected EasyList header from ' + url);
  }
  return liveBytes;
}

/**
 * Downloads every list pinned in `lock` (default: lists.lock.json). A list taken from one
 * file is delivered byte for byte; a list taken from several files is assembled behind an
 * Adblock Plus header. Lists are fetched in lock order, the files of one list in parallel.
 */
async function fetchLockedLists(options) {
  const lock = options.lock ?? LISTS_LOCK;
  const fetchBytes = options.fetchBytes ?? downloadBytes;
  const files = [];
  for (const list of lock.lists) {
    let data;
    if (options.liveEasyList && list.id === 'easylist') {
      data = await fetchLiveEasyList(fetchBytes, list.source);
    } else if (list.files.length === 1 && list.source === undefined) {
      const [file] = list.files;
      data = await fetchVerified(fetchBytes, rawFileUrl(list, file.path, options.rawBase), file.sha256, file.path);
    } else {
      const repoName = list.repository.split('/')[1];
      const parts = await Promise.all(list.files.map(async (file) => ({
        marker: `${repoName}:${file.path}`,
        bytes: await fetchVerified(fetchBytes, rawFileUrl(list, file.path, options.rawBase), file.sha256, file.path),
      })));
      data = Buffer.from(assembleParts(list.name, list.source, list.commit, parts), 'utf8');
    }
    files.push({ fileName: list.output, data });
  }
  return { easyListLiveUrl: EASYLIST_LIVE_URL, files };
}

const LEGACY_OPTIONS = ['antiAd', 'easyListCommit', 'easyListParts', 'easyListBaseUrl', 'easyListLiveUrl'];

/**
 * Downloads and verifies the pinned lists. With any of the options `antiAd`, `easyListCommit`,
 * `easyListParts`, `easyListBaseUrl` or `easyListLiveUrl` (used by the tests), only anti-AD
 * and EasyList are fetched, from the given locations.
 */
export async function fetchAndVerifySnapshots(options = {}) {
  if (!LEGACY_OPTIONS.some((key) => options[key] !== undefined)) {
    return fetchLockedLists(options);
  }
  const liveEasyList = Boolean(options.liveEasyList);
  const fetchBytes = options.fetchBytes ?? downloadBytes;
  const antiAd = options.antiAd ?? ANTI_AD;
  const easyListLiveUrl = options.easyListLiveUrl ?? EASYLIST_LIVE_URL;
  const easyListCommit = options.easyListCommit ?? EASYLIST_COMMIT;
  const easyListParts = options.easyListParts ?? EASYLIST_PARTS;
  const easyListBaseUrl =
    options.easyListBaseUrl ?? `https://raw.githubusercontent.com/${EASYLIST_LIST.repository}/${easyListCommit}`;

  const antiAdBytes = await fetchVerified(fetchBytes, antiAd.url, antiAd.sha256, 'anti-ad-domains.txt');

  let easylistBytes;
  if (liveEasyList) {
    easylistBytes = await fetchLiveEasyList(fetchBytes, easyListLiveUrl);
  } else {
    const parts = await Promise.all(
      easyListParts.map(async ([relPath, sha256]) => ({
        marker: `easylist:${relPath}`,
        bytes: await fetchVerified(fetchBytes, `${easyListBaseUrl}/${relPath}`, sha256, relPath),
      })),
    );
    easylistBytes = Buffer.from(assembleParts('EasyList', easyListLiveUrl, easyListCommit, parts), 'utf8');
  }

  return {
    easyListLiveUrl,
    files: [
      { fileName: 'domains.txt', data: antiAdBytes },
      { fileName: 'easylist.txt', data: easylistBytes },
    ],
  };
}

/**
 * Deliver all verified domain list files into `outDir` using pre-write target
 * checks, same-directory staging temp files, pre-promotion backups, and
 * reverse-order rollback on error so:
 * - conflicting non-file targets (e.g. a directory named easylist.txt) fail before any write;
 * - first-time delivery failures leave zero target/temp/backup files behind;
 * - overwrite failures restore every pre-existing target file byte-for-byte with no leftover temp/backup files.
 */
export async function deliverFilesSafely(outDir, files, fsOps = {}) {
  const ops = {
    stat,
    lstat,
    mkdir,
    writeFile,
    copyFile,
    rename,
    rm,
    ...fsOps,
  };

  let outDirExists = false;
  try {
    const outInfo = await ops.stat(outDir);
    if (!outInfo.isDirectory()) {
      throw new Error(`Output path exists and is not a directory: ${outDir}`);
    }
    outDirExists = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err instanceof Error && err.message.startsWith('Output path exists')
        ? err
        : new Error(`Cannot inspect output directory ${outDir}: ${err.message}`, { cause: err });
    }
  }

  const suffix = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const entries = [];
  for (const item of files) {
    const targetPath = resolve(outDir, item.fileName);
    let existedBefore = false;
    if (outDirExists) {
      try {
        const existing = await ops.lstat(targetPath);
        if (!existing.isFile()) {
          throw new Error(`Target path conflict (exists and is not a regular file): ${targetPath}`);
        }
        existedBefore = true;
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          throw err instanceof Error && err.message.startsWith('Target path conflict')
            ? err
            : new Error(`Cannot inspect target path ${targetPath}: ${err.message}`, { cause: err });
        }
      }
    }
    entries.push({
      fileName: item.fileName,
      data: item.data,
      targetPath,
      tempPath: resolve(outDir, `.${item.fileName}.tmp-${suffix}`),
      backupPath: null,
      existedBefore,
      tempAttempted: false,
      backupAttempted: false,
      promoted: false,
    });
  }

  if (!outDirExists) {
    await ops.mkdir(outDir, { recursive: true });
  }

  try {
    // 1. Write every verified payload into same-directory hidden temp files first
    for (const entry of entries) {
      entry.tempAttempted = true;
      await ops.writeFile(entry.tempPath, entry.data);
    }

    // 2. Back up every pre-existing target file before promoting any new file
    for (const entry of entries) {
      if (entry.existedBefore) {
        entry.backupPath = resolve(outDir, `.${entry.fileName}.bak-${suffix}`);
        entry.backupAttempted = true;
        await ops.copyFile(entry.targetPath, entry.backupPath);
      }
    }

    // 3. Promote all staged temp files into place
    for (const entry of entries) {
      await ops.rename(entry.tempPath, entry.targetPath);
      entry.promoted = true;
    }
  } catch (err) {
    const rollbackErrors = [];

    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (!entry.promoted && entry.tempAttempted) {
        await ops.rm(entry.tempPath, { force: true }).catch((e) =>
          rollbackErrors.push(`remove temp ${entry.fileName}: ${e.message}`),
        );
      }
      if (entry.promoted) {
        if (entry.existedBefore) {
          if (entry.backupPath) {
            try {
              await ops.rename(entry.backupPath, entry.targetPath);
            } catch {
              try {
                await ops.copyFile(entry.backupPath, entry.targetPath);
                await ops.rm(entry.backupPath, { force: true });
              } catch (restoreErr) {
                rollbackErrors.push(`restore ${entry.fileName}: ${restoreErr.message}`);
              }
            }
          } else {
            rollbackErrors.push(`restore ${entry.fileName}: missing backup path`);
          }
        } else {
          await ops.rm(entry.targetPath, { force: true }).catch((e) =>
            rollbackErrors.push(`remove ${entry.fileName}: ${e.message}`),
          );
        }
      } else if (entry.backupAttempted && entry.backupPath) {
        await ops.rm(entry.backupPath, { force: true }).catch((e) =>
          rollbackErrors.push(`remove backup ${entry.fileName}: ${e.message}`),
        );
      }
    }

    const rollbackNote = rollbackErrors.length > 0 ? ` (rollback errors: ${rollbackErrors.join('; ')})` : '';
    throw new Error(`Failed to deliver restored domain files: ${err.message}${rollbackNote}`, { cause: err });
  }

  // 4. All files are committed; clean up backups without rolling back on cleanup failure
  const leftoverBackups = [];
  for (const entry of entries) {
    if (!entry.backupPath) continue;
    try {
      await ops.rm(entry.backupPath, { force: true });
      entry.backupPath = null;
    } catch (cleanupErr) {
      leftoverBackups.push({ path: entry.backupPath, error: cleanupErr.message });
    }
  }

  if (leftoverBackups.length > 0) {
    const leftoverPaths = leftoverBackups.map((item) => item.path);
    const warn = ops.warn ?? console.warn;
    warn(
      `WARNING: Restore completed, but failed to clean up leftover backup file(s): ${leftoverPaths.join(', ')}`,
    );
  }

  return {
    deliveredFiles: entries.map((entry) => entry.targetPath),
    leftoverBackups: leftoverBackups.map((item) => item.path),
  };
}

export async function restoreDomains(options = {}) {
  const outDir = resolve(options.outDir ?? fileURLToPath(new URL('..', import.meta.url)));
  const verified = await fetchAndVerifySnapshots(options);
  const delivery = await deliverFilesSafely(outDir, verified.files, options.fsOps);
  return {
    outDir,
    liveEasyList: Boolean(options.liveEasyList),
    easyListLiveUrl: verified.easyListLiveUrl,
    deliveredFiles: delivery.deliveredFiles,
    leftoverBackups: delivery.leftoverBackups,
  };
}

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  // realpath both sides: macOS tmpdir symlinks vs ESM realpath'd module URL else mismatch silently.
  const entry = realpathSync(resolve(process.argv[1]));
  const self = realpathSync(fileURLToPath(metaUrl));
  return process.platform === 'win32'
    ? entry.toLowerCase() === self.toLowerCase()
    : entry === self;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const setExitCode =
    deps.setExitCode ??
    ((code) => {
      process.exitCode = code;
    });

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        'live-easylist': { type: 'boolean', default: false },
        'out-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    error(`ERROR: ${err.message}`);
    setExitCode(1);
    return { ok: false, error: err };
  }

  const { values } = parsed;
  if (values.help) {
    printUsage(log);
    return { ok: true, help: true };
  }

  const liveEasyList = values['live-easylist'];
  const outDir = values['out-dir']
    ? resolve(deps.cwd ?? process.cwd(), values['out-dir'])
    : resolve(deps.outDir ?? fileURLToPath(new URL('..', import.meta.url)));

  try {
    const result = await restoreDomains({
      ...deps,
      outDir,
      liveEasyList,
    });
    log('Restored verified anti-AD snapshot');
    if (liveEasyList) {
      log('Downloaded live EasyList from', result.easyListLiveUrl);
    } else {
      log('Restored verified EasyList snapshot');
    }
    const others = result.deliveredFiles.length - 2;
    if (others > 0) log(`Restored ${others} further verified list snapshot${others === 1 ? '' : 's'}`);
    return { ok: true, result };
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    setExitCode(1);
    return { ok: false, error: err };
  }
}

if (isEntrypoint(import.meta.url)) {
  await main();
}
