import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { copyFile, lstat, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const ANTI_AD = Object.freeze({
  url: 'https://raw.githubusercontent.com/privacy-protection-tools/anti-AD/3c730d21fb1e88f810c6c481f34300bbd2e06891/anti-ad-domains.txt',
  sha256: 'd8271267916e4729b106341d3b8d328d3e7cb8917528681b4ca986612b9ca878',
});

export const EASYLIST_LIVE_URL = 'https://easylist.to/easylist/easylist.txt';
export const EASYLIST_COMMIT = 'ac87e309989b4208be82475803f0d5fbb4fd4e98';
export const EASYLIST_PARTS = Object.freeze([
  Object.freeze(['easylist/easylist_adservers.txt', '06ed739528f32f1cf157f0b9d5a808c5a0bb8e3b74ae1b95b099810af7377289']),
  Object.freeze(['easylist/easylist_thirdparty.txt', '9abadba5b81a2521df6e8171d63b1b259e5776969c7b767ce188c71078f6cb5b']),
  Object.freeze(['easylist/easylist_specific_block.txt', '11eb54ddfbdb195188dbc57bc9c0272fca613929e6e4ce159ecad81eec520efc']),
  Object.freeze(['easylist_adult/adult_adservers.txt', '0061e05d59f428f4abaee0d5a9b010a2a200b0f7202da68b23397cf048986be9']),
  Object.freeze(['easylist_adult/adult_thirdparty.txt', '20698d9e841fca2cd5b2bc6204142e9aac39e2d576a57a3494373d4a0acf22c7']),
  Object.freeze(['easylist_adult/adult_specific_block.txt', '5ed5f87390c60acb2873f695fd3f4c3259f23eabcba9c4801559507d536b8c41']),
  Object.freeze(['easylist/easylist_allowlist.txt', 'bde64b1d292b91dfe5769e1adacad7a43179b76647a159cbc1e8a852de6782ea']),
  Object.freeze(['easylist_adult/adult_allowlist.txt', '79e8ea566e5a85b894a0c0fae64327bbeca7efd32532e1709dc7ce8abd5a1e84']),
]);

function printUsage(log = console.log) {
  log(`Usage: node scripts/restore-domains.mjs [options]

Download and verify anti-AD and EasyList inputs before delivering domains.txt
and easylist.txt together into the target directory.

Options:
  --live-easylist   Download live EasyList from ${EASYLIST_LIVE_URL}
  --out-dir <dir>   Target directory (default: repository root)
  -h, --help        Show this help`);
}

export function downloadBytes(url, redirectsLeft = 5) {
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
          return resolvePromise(downloadBytes(new URL(res.headers.location, url).href, redirectsLeft - 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`Download failed (${res.statusCode}): ${url}`));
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

export async function fetchAndVerifySnapshots(options = {}) {
  const liveEasyList = Boolean(options.liveEasyList);
  const fetchBytes = options.fetchBytes ?? downloadBytes;
  const antiAd = options.antiAd ?? ANTI_AD;
  const easyListLiveUrl = options.easyListLiveUrl ?? EASYLIST_LIVE_URL;
  const easyListCommit = options.easyListCommit ?? EASYLIST_COMMIT;
  const easyListParts = options.easyListParts ?? EASYLIST_PARTS;
  const easyListBaseUrl =
    options.easyListBaseUrl ?? `https://raw.githubusercontent.com/easylist/easylist/${easyListCommit}`;

  const antiAdBytes = toBuffer(await fetchBytes(antiAd.url), 'anti-ad-domains.txt');
  verifySha256(antiAdBytes, antiAd.sha256, 'anti-ad-domains.txt');

  let easylistBytes;
  if (liveEasyList) {
    const liveBytes = toBuffer(await fetchBytes(easyListLiveUrl), easyListLiveUrl);
    const text = liveBytes.toString('utf8');
    if (!text.startsWith('[Adblock Plus')) {
      throw new Error('Unexpected EasyList header from ' + easyListLiveUrl);
    }
    easylistBytes = liveBytes;
  } else {
    const parts = await Promise.all(
      easyListParts.map(async ([relPath, sha256]) => {
        const url = `${easyListBaseUrl}/${relPath}`;
        const bytes = toBuffer(await fetchBytes(url), relPath);
        verifySha256(bytes, sha256, relPath);
        return `! *** easylist:${relPath} ***\n` + bytes.toString('utf8');
      }),
    );
    const body =
      `[Adblock Plus 2.0]\n! Title: EasyList\n! Source: ${easyListLiveUrl}\n! Commit: ${easyListCommit}\n` +
      parts.join('\n');
    easylistBytes = Buffer.from(body, 'utf8');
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
