import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

import { checkBudget, loadEnabledSites } from './check-budget.mjs';
import { readLock } from './lists-lock.mjs';
import { FIXED_ZIP_META, compareAscii, createDeterministicZip, readZip } from './zip.mjs';

const execFileAsync = promisify(execFile);

export const EXIT_CODES = Object.freeze({
  OK: 0,
  INPUT_ERROR: 2,
  BUILD_FAILED: 3,
  BUDGET_FAILED: 4,
  PACKAGE_FAILED: 5,
});

class PackageError extends Error {
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function printUsage() {
  console.log(`Usage: node scripts/package-candidate.mjs [options]

Build, budget-verify, and deterministically package an offline private-beta candidate ZIP.
Reuses build.mjs (--mode prod) and scripts/check-budget.mjs, selects only manifest-derived
production files, verifies the generated ZIP, and promotes artifacts safely on success.

Options:
  --out-dir <dir>      Output directory for ZIP, metadata, checksum, and report
                       (default: <repo>/dist-candidate)
  --lists <lock>       List lock file; each list becomes its own ruleset, compiled from the
                       restored list file next to the lock (default: <repo>/lists.lock.json)
  --domains <path>     Compile these files into a single ruleset instead (repeatable;
                       cannot be combined with --lists)
  --rules-dir <dir>    Site rules directory (default: <repo>/rules)
  --disable <id>       Disable a site rule ID (repeatable)
  --build-dir <dir>    Build into this directory instead of a fresh temp dir (preserves _metadata
                       in-place while excluding it from the ZIP)
  --from-dist <dir>    Package an already-built production dist directory (mutually exclusive
                       with --build-dir; still runs budget checks and manifest-derived selection)
  --name <basename>    Override candidate artifact basename
                       (default: quietpage-<manifestVersion>-<shortSha>)
  --target <browser>   chrome (default) or firefox
  --git-sha <sha>      Override Git SHA (40-hex or 7-40 hex, for detached/archive builds)
  --allow-network      Do not force CARGO_NET_OFFLINE=true during build
  -h, --help           Show this help

Outputs in --out-dir:
  <name>.zip           Deterministic extension ZIP with manifest.json at root
  <name>.metadata.json Reproducible metadata (Git SHA, version, input/file/ZIP hashes, tools)
  <name>.sha256        SHA-256 checksum file for <name>.zip
  <name>.report.json   External local run report (timestamps, absolute paths, excluded _metadata)

Exit codes:
  0  Success
  2  Invalid arguments or missing/unreadable input files
  3  Production build failed (build.mjs / domain-compiler)
  4  Production budget check failed (scripts/check-budget.mjs)
  5  ZIP generation, verification, or safe delivery failed
`);
}

async function execVersion(command, args, cwd) {
  try {
    const { stdout } = await execFileAsync(command, args, { cwd, windowsHide: true });
    return stdout.trim();
  } catch (err) {
    throw new PackageError(
      `Failed to read tool version via "${command} ${args.join(' ')}": ${err.message}`,
      EXIT_CODES.PACKAGE_FAILED,
    );
  }
}

async function resolveGitInfo(repoRoot, explicitSha) {
  let dirty = null;
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd: repoRoot,
      windowsHide: true,
    });
    dirty = stdout.trim().length > 0;
  } catch {
    dirty = null;
  }

  if (explicitSha !== undefined) {
    const normalized = explicitSha.trim().toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(normalized)) {
      throw new PackageError(`Invalid --git-sha value: ${explicitSha}`, EXIT_CODES.INPUT_ERROR);
    }
    return { sha: normalized, shortSha: normalized.slice(0, 7), dirty };
  }

  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      windowsHide: true,
    });
    const sha = stdout.trim().toLowerCase();
    return { sha, shortSha: sha.slice(0, 7), dirty };
  } catch (err) {
    throw new PackageError(
      `Could not determine Git SHA (pass --git-sha if building outside Git): ${err.message}`,
      EXIT_CODES.INPUT_ERROR,
    );
  }
}

async function inspectInputLists(domainPaths) {
  if (!Array.isArray(domainPaths) || domainPaths.length === 0) {
    throw new PackageError('At least one --domains input file is required', EXIT_CODES.INPUT_ERROR);
  }
  const records = [];
  for (const inputPath of domainPaths) {
    let info;
    try {
      info = await stat(inputPath);
    } catch {
      throw new PackageError(`Required input file not found: ${inputPath}`, EXIT_CODES.INPUT_ERROR);
    }
    if (!info.isFile()) {
      throw new PackageError(`Input path is not a regular file: ${inputPath}`, EXIT_CODES.INPUT_ERROR);
    }
    const data = await readFile(inputPath);
    if (data.length === 0) {
      throw new PackageError(`Input file is empty: ${inputPath}`, EXIT_CODES.INPUT_ERROR);
    }
    records.push({
      name: basename(inputPath),
      absPath: inputPath,
      bytes: data.length,
      sha256: sha256Hex(data),
    });
  }
  return records;
}

function validateSafeBasename(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(name) || name.startsWith('.')) {
    throw new PackageError(`Invalid candidate basename: ${name}`, EXIT_CODES.INPUT_ERROR);
  }
  return name;
}

/**
 * Safely deliver staged files into `outDir` using pre-write conflict checks,
 * same-directory temporary files, and complete rollback so:
 * - conflicting non-file targets (e.g. a directory with the same name) fail before any write;
 * - first-time delivery failures leave zero newly promoted/temp files behind;
 * - redelivery failures restore all pre-existing files byte-for-byte with no leftover temp/backup files.
 */
export async function deliverArtifactsSafely(outDir, files, fsOps = {}) {
  const ops = {
    lstat,
    mkdir,
    copyFile,
    rename,
    rm,
    ...fsOps,
  };

  // 0. Pre-validate outDir and every target path before writing anything into outDir
  let outDirExists = false;
  try {
    const outInfo = await ops.lstat(outDir);
    if (!outInfo.isDirectory()) {
      throw new PackageError(
        `Output path exists and is not a directory: ${outDir}`,
        EXIT_CODES.PACKAGE_FAILED,
      );
    }
    outDirExists = true;
  } catch (err) {
    if (err instanceof PackageError) throw err;
    if (err?.code !== 'ENOENT') {
      throw new PackageError(`Cannot inspect output directory ${outDir}: ${err.message}`, EXIT_CODES.PACKAGE_FAILED);
    }
  }

  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const entries = [];
  for (const item of files) {
    const targetPath = resolve(outDir, item.fileName);
    let existedBefore = false;
    if (outDirExists) {
      try {
        const existing = await ops.lstat(targetPath);
        if (!existing.isFile()) {
          throw new PackageError(
            `Target path conflict (exists and is not a regular file): ${targetPath}`,
            EXIT_CODES.PACKAGE_FAILED,
          );
        }
        existedBefore = true;
      } catch (err) {
        if (err instanceof PackageError) throw err;
        if (err?.code !== 'ENOENT') {
          throw new PackageError(
            `Cannot inspect target path ${targetPath}: ${err.message}`,
            EXIT_CODES.PACKAGE_FAILED,
          );
        }
      }
    }
    entries.push({
      fileName: item.fileName,
      stagedPath: item.stagedPath,
      targetPath,
      tempPath: resolve(outDir, `.${item.fileName}.tmp-${suffix}`),
      backupPath: null,
      existedBefore,
      tempCreated: false,
      promoted: false,
    });
  }

  await ops.mkdir(outDir, { recursive: true });

  try {
    // 1. Copy every staged artifact into hidden temp files inside outDir first
    for (const entry of entries) {
      await ops.copyFile(entry.stagedPath, entry.tempPath);
      entry.tempCreated = true;
    }

    // 2. Snapshot every pre-existing target file before promoting any new file
    for (const entry of entries) {
      if (entry.existedBefore) {
        const backupPath = resolve(outDir, `.${entry.fileName}.bak-${suffix}`);
        await ops.copyFile(entry.targetPath, backupPath);
        entry.backupPath = backupPath;
      }
    }

    // 3. Promote all temp files into place
    for (const entry of entries) {
      await ops.rename(entry.tempPath, entry.targetPath);
      entry.promoted = true;
    }
  } catch (err) {
    const rollbackErrors = [];

    // Roll back in reverse order: restore overwritten files, remove newly created files, and clean temp/backup files
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (!entry.promoted && entry.tempCreated) {
        await ops.rm(entry.tempPath, { force: true }).catch((e) => rollbackErrors.push(e.message));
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
      } else if (entry.backupPath) {
        await ops.rm(entry.backupPath, { force: true }).catch((e) => rollbackErrors.push(e.message));
      }
    }

    const rollbackNote = rollbackErrors.length > 0 ? ` (rollback errors: ${rollbackErrors.join('; ')})` : '';
    throw new PackageError(
      `Failed to deliver candidate artifacts: ${err.message}${rollbackNote}`,
      EXIT_CODES.PACKAGE_FAILED,
    );
  }

  // 4. All artifacts are promoted and delivery is complete; clean up backups without rolling back on failure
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
      `WARNING: Delivery completed, but failed to clean up leftover backup file(s): ${leftoverPaths.join(', ')}`,
    );
  }

  return {
    leftoverBackups: leftoverBackups.map((item) => item.path),
  };
}

/**
 * Verify a generated candidate ZIP by reading it back from disk, validating
 * deterministic header fields, exact file set, CRC-32, byte-for-byte content,
 * and root manifest.json.
 */
function verifyPackagedZip(zipBuffer, expectedFiles, sourceBuffers, expectedVersion) {
  const parsed = readZip(zipBuffer);
  const actualNames = parsed.map((entry) => entry.name);
  const sortedExpected = [...expectedFiles].sort(compareAscii);

  if (actualNames.length !== sortedExpected.length) {
    throw new PackageError(
      `ZIP entry count mismatch: expected ${sortedExpected.length}, got ${actualNames.length}`,
      EXIT_CODES.PACKAGE_FAILED,
    );
  }

  for (let i = 0; i < sortedExpected.length; i += 1) {
    const expectedName = sortedExpected[i];
    const entry = parsed[i];
    if (entry.name !== expectedName) {
      throw new PackageError(
        `ZIP entry order/name mismatch at index ${i}: expected ${expectedName}, got ${entry.name}`,
        EXIT_CODES.PACKAGE_FAILED,
      );
    }
    if (entry.name.startsWith('_metadata/') || entry.name === '_metadata') {
      throw new PackageError(`Forbidden _metadata entry found in ZIP: ${entry.name}`, EXIT_CODES.PACKAGE_FAILED);
    }
    if (
      entry.method !== FIXED_ZIP_META.method ||
      entry.flags !== FIXED_ZIP_META.flags ||
      entry.modTime !== FIXED_ZIP_META.dosTime ||
      entry.modDate !== FIXED_ZIP_META.dosDate ||
      entry.versionMadeBy !== FIXED_ZIP_META.versionMadeBy ||
      entry.externalAttrs !== FIXED_ZIP_META.externalAttrs ||
      entry.extraLength !== 0
    ) {
      throw new PackageError(`Non-deterministic ZIP header metadata on entry: ${entry.name}`, EXIT_CODES.PACKAGE_FAILED);
    }
    const expectedBuf = sourceBuffers.get(expectedName);
    if (!expectedBuf || !entry.data.equals(expectedBuf)) {
      throw new PackageError(`ZIP content mismatch for ${entry.name}`, EXIT_CODES.PACKAGE_FAILED);
    }
  }

  const manifestEntry = parsed.find((entry) => entry.name === 'manifest.json');
  if (!manifestEntry) {
    throw new PackageError('ZIP root is missing manifest.json', EXIT_CODES.PACKAGE_FAILED);
  }
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  if (manifest.version !== expectedVersion) {
    throw new PackageError(
      `ZIP manifest.json version mismatch: expected ${expectedVersion}, got ${manifest.version}`,
      EXIT_CODES.PACKAGE_FAILED,
    );
  }

  return parsed;
}

export async function packageCandidate(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? fileURLToPath(new URL('..', import.meta.url)));
  const outDir = resolve(options.outDir ?? resolve(repoRoot, 'dist-candidate'));
  const rulesDir = resolve(options.rulesDir ?? resolve(repoRoot, 'rules'));
  const disable = Array.isArray(options.disable) ? options.disable : [];
  const offline = options.offline !== false;
  const target = options.target ?? 'chrome';
  if (target !== 'chrome' && target !== 'firefox') {
    throw new PackageError(`Unknown target: ${target}`, EXIT_CODES.INPUT_ERROR);
  }
  const useDomains = Array.isArray(options.domains) && options.domains.length > 0;
  if (useDomains && options.lists !== undefined) {
    throw new PackageError('--lists and --domains cannot be used together', EXIT_CODES.INPUT_ERROR);
  }
  const lockPath = useDomains ? null : resolve(options.lists ?? resolve(repoRoot, 'lists.lock.json'));
  let domainPaths;
  if (useDomains) {
    domainPaths = options.domains.map((p) => resolve(p));
  } else {
    try {
      domainPaths = readLock(lockPath).lists.map((list) => resolve(dirname(lockPath), list.output));
    } catch (err) {
      throw new PackageError(`Cannot read list lock ${lockPath}: ${err.message}`, EXIT_CODES.INPUT_ERROR);
    }
  }

  if (options.buildDir && options.fromDist) {
    throw new PackageError(
      '--build-dir and --from-dist cannot be used together',
      EXIT_CODES.INPUT_ERROR,
    );
  }

  // 1. Validate inputs before creating or modifying anything
  const inputRecords = await inspectInputLists(domainPaths);
  const gitInfo = await resolveGitInfo(repoRoot, options.gitSha);
  let sites;
  try {
    sites = await loadEnabledSites(rulesDir, disable);
  } catch (err) {
    throw new PackageError(`Failed to load rules from ${rulesDir}: ${err.message}`, EXIT_CODES.INPUT_ERROR);
  }

  if (options.fromDist) {
    const fromDistPath = resolve(options.fromDist);
    let info;
    try {
      info = await stat(fromDistPath);
    } catch {
      throw new PackageError(`--from-dist directory not found: ${fromDistPath}`, EXIT_CODES.INPUT_ERROR);
    }
    if (!info.isDirectory()) {
      throw new PackageError(`--from-dist path is not a directory: ${fromDistPath}`, EXIT_CODES.INPUT_ERROR);
    }
  }

  const stageDir = await mkdtemp(resolve(tmpdir(), 'quietpage-candidate-stage-'));
  try {
    // 2. Run production build unless --from-dist was specified
    let distDir;
    let buildMode;
    if (options.fromDist) {
      distDir = resolve(options.fromDist);
      buildMode = 'from-dist';
    } else {
      distDir = options.buildDir ? resolve(options.buildDir) : resolve(stageDir, 'dist');
      buildMode = options.buildDir ? 'build-dir' : 'fresh-build';
      const buildArgs = [
        resolve(repoRoot, 'build.mjs'),
        '--mode',
        'prod',
        '--rules-dir',
        rulesDir,
        '--out',
        distDir,
        '--target',
        target,
      ];
      for (const d of disable) {
        buildArgs.push('--disable', d);
      }
      if (useDomains) {
        for (const p of domainPaths) buildArgs.push('--domains', p);
      } else {
        buildArgs.push('--lists', lockPath);
      }
      try {
        await execFileAsync(process.execPath, buildArgs, {
          cwd: repoRoot,
          env: offline ? { ...process.env, CARGO_NET_OFFLINE: 'true' } : { ...process.env },
          windowsHide: true,
        });
      } catch (err) {
        const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join('\n').trim();
        throw new PackageError(`Production build failed:\n${detail}`, EXIT_CODES.BUILD_FAILED);
      }
    }

    // 3. Validate built dist against production budget and obtain manifest-derived allowlist
    const budget = await checkBudget(distDir, { sites });
    if (!budget.ok) {
      throw new PackageError(
        `Production budget check failed:\n${budget.errors.map((e) => `  - ${e}`).join('\n')}`,
        EXIT_CODES.BUDGET_FAILED,
      );
    }

    const expectedFiles = [...budget.expectedFiles].sort(compareAscii);
    if (!expectedFiles.includes('manifest.json')) {
      throw new PackageError('Expected production file list is missing manifest.json', EXIT_CODES.BUDGET_FAILED);
    }

    // 4. Read only manifest-derived production files (explicitly excluding _metadata or anything else)
    const sourceBuffers = new Map();
    const zipInputs = [];
    for (const relPath of expectedFiles) {
      if (relPath.startsWith('_metadata/') || relPath === '_metadata') {
        throw new PackageError(`Refusing to include _metadata path: ${relPath}`, EXIT_CODES.PACKAGE_FAILED);
      }
      const data = await readFile(resolve(distDir, relPath));
      sourceBuffers.set(relPath, data);
      zipInputs.push({ name: relPath, data });
    }

    const manifest = JSON.parse(sourceBuffers.get('manifest.json').toString('utf8'));
    const manifestVersion = manifest.version;
    if (typeof manifestVersion !== 'string' || manifestVersion.length === 0) {
      throw new PackageError('Built manifest.json is missing a valid version', EXIT_CODES.BUDGET_FAILED);
    }

    const artifactBase = validateSafeBasename(
      options.name ?? `quietpage-${manifestVersion}${target === 'firefox' ? '-firefox' : ''}-${gitInfo.shortSha}`,
    );

    // 5. Create deterministic ZIP in staging dir and verify it by reading back
    const { buffer: zipBuffer, entries: zipEntries } = createDeterministicZip(zipInputs);
    const stagedZipPath = resolve(stageDir, `${artifactBase}.zip`);
    await writeFile(stagedZipPath, zipBuffer);

    const readBackZip = await readFile(stagedZipPath);
    verifyPackagedZip(readBackZip, expectedFiles, sourceBuffers, manifestVersion);

    const zipSha256 = sha256Hex(readBackZip);

    // 6. Collect toolchain versions
    const [rustcVersion, cargoVersion] = await Promise.all([
      execVersion('rustc', ['--version'], repoRoot),
      execVersion('cargo', ['--version'], repoRoot),
    ]);

    // 7. Build deterministic metadata JSON (no volatile local time or absolute paths)
    const metadata = {
      schemaVersion: 1,
      packageName: 'quietpage',
      manifestVersion,
      git: {
        sha: gitInfo.sha,
        shortSha: gitInfo.shortSha,
      },
      inputs: inputRecords.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })),
      zip: {
        fileName: `${artifactBase}.zip`,
        bytes: readBackZip.length,
        sha256: zipSha256,
        format: {
          method: 'deflate',
          deflateLevel: FIXED_ZIP_META.deflateLevel,
          mtime: FIXED_ZIP_META.isoTime,
          unixMode: FIXED_ZIP_META.unixMode,
          utf8Flag: true,
          order: FIXED_ZIP_META.order,
        },
      },
      files: zipEntries,
      budget: {
        ok: budget.ok,
        ...budget.metrics,
      },
      tools: {
        node: process.version,
        rustc: rustcVersion,
        cargo: cargoVersion,
        zip: 'scripts/zip.mjs (node:zlib deflateRawSync level=9)',
      },
    };

    const metadataText = JSON.stringify(metadata, null, 2) + '\n';
    const checksumText = `${zipSha256}  ${artifactBase}.zip\n`;

    // 8. Build external local run report (holds volatile timestamp and absolute paths)
    const report = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      offline,
      repoRoot,
      outDir,
      gitDirty: gitInfo.dirty,
      buildSource: {
        mode: buildMode,
        distDir,
        rulesDir,
        excludedMetadataFiles: budget.ignoredMetadataFiles,
      },
      inputPaths: inputRecords.map((r) => r.absPath),
      artifacts: {
        zip: resolve(outDir, `${artifactBase}.zip`),
        metadata: resolve(outDir, `${artifactBase}.metadata.json`),
        checksum: resolve(outDir, `${artifactBase}.sha256`),
        report: resolve(outDir, `${artifactBase}.report.json`),
      },
      verification: {
        budgetOk: true,
        zipVerified: true,
        entryCount: zipEntries.length,
      },
      platform: {
        os: process.platform,
        arch: process.arch,
      },
      summary: {
        gitSha: gitInfo.sha,
        manifestVersion,
        zipSha256,
      },
    };
    const reportText = JSON.stringify(report, null, 2) + '\n';

    const stagedMetadataPath = resolve(stageDir, `${artifactBase}.metadata.json`);
    const stagedChecksumPath = resolve(stageDir, `${artifactBase}.sha256`);
    const stagedReportPath = resolve(stageDir, `${artifactBase}.report.json`);
    await Promise.all([
      writeFile(stagedMetadataPath, metadataText, 'utf8'),
      writeFile(stagedChecksumPath, checksumText, 'utf8'),
      writeFile(stagedReportPath, reportText, 'utf8'),
    ]);

    // 9. Deliver verified artifacts safely into outDir
    const delivery = await deliverArtifactsSafely(outDir, [
      { fileName: `${artifactBase}.zip`, stagedPath: stagedZipPath },
      { fileName: `${artifactBase}.metadata.json`, stagedPath: stagedMetadataPath },
      { fileName: `${artifactBase}.sha256`, stagedPath: stagedChecksumPath },
      { fileName: `${artifactBase}.report.json`, stagedPath: stagedReportPath },
    ]);

    return {
      artifactBase,
      outDir,
      zipPath: resolve(outDir, `${artifactBase}.zip`),
      metadataPath: resolve(outDir, `${artifactBase}.metadata.json`),
      checksumPath: resolve(outDir, `${artifactBase}.sha256`),
      reportPath: resolve(outDir, `${artifactBase}.report.json`),
      leftoverBackups: delivery.leftoverBackups,
      metadata,
      report,
    };
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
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

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: false,
      options: {
        'out-dir': { type: 'string' },
        domains: { type: 'string', multiple: true, default: [] },
        lists: { type: 'string' },
        'rules-dir': { type: 'string' },
        disable: { type: 'string', multiple: true, default: [] },
        'build-dir': { type: 'string' },
        'from-dist': { type: 'string' },
        name: { type: 'string' },
        'git-sha': { type: 'string' },
        target: { type: 'string' },
        'allow-network': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exitCode = EXIT_CODES.INPUT_ERROR;
    return;
  }

  const { values } = parsed;
  if (values.help) {
    printUsage();
    return;
  }

  try {
    const result = await packageCandidate({
      outDir: values['out-dir'] ? resolve(process.cwd(), values['out-dir']) : undefined,
      domains: values.domains.length > 0 ? values.domains.map((p) => resolve(process.cwd(), p)) : undefined,
      lists: values.lists === undefined ? undefined : resolve(process.cwd(), values.lists),
      rulesDir: values['rules-dir'] ? resolve(process.cwd(), values['rules-dir']) : undefined,
      disable: values.disable,
      buildDir: values['build-dir'] ? resolve(process.cwd(), values['build-dir']) : undefined,
      fromDist: values['from-dist'] ? resolve(process.cwd(), values['from-dist']) : undefined,
      name: values.name,
      gitSha: values['git-sha'],
      target: values.target,
      offline: !values['allow-network'],
    });

    console.log(`Packaged candidate: ${result.zipPath}`);
    console.log(`  version : ${result.metadata.manifestVersion}`);
    console.log(`  git sha : ${result.metadata.git.sha}`);
    console.log(`  files   : ${result.metadata.files.length} (${result.metadata.budget.bytes} bytes uncompressed)`);
    console.log(
      `  rules   : ${result.metadata.budget.rules} (block: ${result.metadata.budget.blockRules}, allow: ${result.metadata.budget.allowRules}, ${result.metadata.budget.requestDomains} domains)`,
    );
    console.log(`  zip     : ${result.metadata.zip.bytes} bytes, sha256=${result.metadata.zip.sha256}`);
    console.log(`  meta    : ${result.metadataPath}`);
    console.log(`  report  : ${result.reportPath}`);
  } catch (err) {
    const code = err instanceof PackageError ? err.exitCode : EXIT_CODES.PACKAGE_FAILED;
    console.error(`ERROR (exit ${code}): ${err.message}`);
    process.exitCode = code;
  }
}

if (isEntrypoint(import.meta.url)) {
  await main();
}
