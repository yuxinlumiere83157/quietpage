import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { EXIT_CODES, deliverArtifactsSafely } from './package-candidate.mjs';
import { FIXED_ZIP_META, createDeterministicZip, readZip } from './zip.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PACKAGER_SCRIPT = resolve(REPO_ROOT, 'scripts/package-candidate.mjs');
const CARGO_TARGET_DIR = resolve(REPO_ROOT, 'target');

const FIXED_DOMAINS = '#TOTAL_LINES=2\nads.alpha.test\ntracker.beta.test\n';
const FIXED_EASYLIST = [
  '[Adblock Plus 2.0]',
  '! Title: Fixed EasyList Fixture',
  '||banner.gamma.test^$third-party',
  '||ads.alpha.test^',
  '@@||allow.gamma.test^',
  '',
].join('\n');
const FIXED_SHA = 'fa8f31180b23aec2d87b999a77c1f7e0a9bc26ad';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function copySourceTree(destDir) {
  await mkdir(destDir, { recursive: true });
  for (const item of [
    'Cargo.toml',
    'Cargo.lock',
    'crates',
    'package.json',
    'build.mjs',
    'background.js',
    'blocked',
    'lists',
    'lists.lock.json',
    'locales',
    'options',
    'popup',
    'runtime',
    'rules',
    'scripts',
  ]) {
    await cp(resolve(REPO_ROOT, item), join(destDir, item), { recursive: true });
  }
}

async function runPackager(cwd, args) {
  return execFileAsync(process.execPath, [join(cwd, 'scripts/package-candidate.mjs'), ...args], {
    cwd,
    env: {
      ...process.env,
      CARGO_NET_OFFLINE: 'true',
      CARGO_TARGET_DIR,
    },
    windowsHide: true,
  });
}

describe('deterministic zip', () => {
  it('produces identical bytes regardless of entry order and verifies on read-back', () => {
    const entriesA = [
      { name: 'popup.js', data: Buffer.from('console.log(1);\n') },
      { name: 'manifest.json', data: Buffer.from('{"manifest_version":3}\n') },
      { name: 'anti_ad.json', data: Buffer.from('[]') },
    ];
    const entriesB = [entriesA[2], entriesA[0], entriesA[1]];

    const zipA = createDeterministicZip(entriesA);
    const zipB = createDeterministicZip(entriesB);
    assert.deepEqual(zipA.buffer, zipB.buffer);
    assert.deepEqual(
      zipA.entries.map((e) => e.path),
      ['anti_ad.json', 'manifest.json', 'popup.js'],
    );

    const parsed = readZip(zipA.buffer);
    assert.deepEqual(
      parsed.map((e) => e.name),
      ['anti_ad.json', 'manifest.json', 'popup.js'],
    );
    for (const entry of parsed) {
      assert.equal(entry.modTime, FIXED_ZIP_META.dosTime);
      assert.equal(entry.modDate, FIXED_ZIP_META.dosDate);
      assert.equal(entry.flags, FIXED_ZIP_META.flags);
      assert.equal(entry.method, FIXED_ZIP_META.method);
      assert.equal(entry.externalAttrs, FIXED_ZIP_META.externalAttrs);
      assert.equal(entry.extraLength, 0);
    }
    assert.equal(parsed[1].data.toString('utf8'), '{"manifest_version":3}\n');

    // Corrupt compressed payload byte of first entry (offset 30 + name length) and verify readZip fails
    const corruptedPayload = Buffer.from(zipA.buffer);
    corruptedPayload[30 + 'anti_ad.json'.length] ^= 0xff;
    assert.throws(() => readZip(corruptedPayload));

    // Corrupt local header CRC-32 byte (offset 14) and verify readZip catches header mismatch
    const corruptedHeader = Buffer.from(zipA.buffer);
    corruptedHeader[14] ^= 0xff;
    assert.throws(() => readZip(corruptedHeader), /local header metadata mismatch/);
  });

  it('rejects unsafe, duplicate, or empty ZIP paths', () => {
    assert.throws(() => createDeterministicZip([]), /at least one entry/);
    assert.throws(
      () => createDeterministicZip([{ name: '../escape.txt', data: Buffer.from('x') }]),
      /Unsafe ZIP entry path/,
    );
    assert.throws(
      () => createDeterministicZip([{ name: '/abs.txt', data: Buffer.from('x') }]),
      /Invalid ZIP entry path/,
    );
    assert.throws(
      () =>
        createDeterministicZip([
          { name: 'a.txt', data: Buffer.from('1') },
          { name: 'a.txt', data: Buffer.from('2') },
        ]),
      /Duplicate ZIP entry path/,
    );
  });
});

describe('package-candidate CLI', () => {
  it('builds byte-identical ZIP and metadata across independent paths, CRLF/LF sources, and different mtimes', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'quietpage-pkg-repro-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));

    const srcA = join(tmp, 'workspace-a-lf');
    const srcB = join(tmp, 'workspace-b-crlf');
    const outA = join(tmp, 'out-a');
    const outB = join(tmp, 'out-b');

    await Promise.all([copySourceTree(srcA), copySourceTree(srcB)]);

    const textSources = [
      'background.js',
      'popup/popup.html',
      'popup/popup.js',
      'options/options.html',
      'options/options.js',
      'runtime/reader.js',
      'runtime/pause-sync.js',
      'runtime/settings.js',
      'runtime/custom-rules.js',
      'runtime/lists.js',
      'runtime/strict.js',
      'runtime/i18n.js',
      'runtime/cleaners/json-cleaner.js',
      'runtime/cleaners/shadow-card-filter.js',
    ];
    for (const rel of textSources) {
      const lf = (await readFile(join(srcA, rel), 'utf8')).replaceAll('\r\n', '\n');
      await writeFile(join(srcA, rel), lf, 'utf8');
      await writeFile(join(srcB, rel), lf.replaceAll('\n', '\r\n'), 'utf8');
      // Shift mtime in workspace B by +1 day
      const shifted = new Date('2025-06-15T12:34:56Z');
      await utimes(join(srcB, rel), shifted, shifted);
    }

    const domainsA = join(srcA, 'domains.txt');
    const easylistA = join(srcA, 'easylist.txt');
    const domainsB = join(srcB, 'domains.txt');
    const easylistB = join(srcB, 'easylist.txt');
    await Promise.all([
      writeFile(domainsA, FIXED_DOMAINS, 'utf8'),
      writeFile(easylistA, FIXED_EASYLIST, 'utf8'),
      writeFile(domainsB, FIXED_DOMAINS, 'utf8'),
      writeFile(easylistB, FIXED_EASYLIST, 'utf8'),
      // The default build compiles every list in lists.lock.json.
      ...[srcA, srcB].flatMap((src) => ['easyprivacy.txt', 'easylistchina.txt']
        .map((name) => writeFile(join(src, name), FIXED_EASYLIST, 'utf8'))),
      // The host list used for strict blocking only.
      ...[srcA, srcB].map((src) => writeFile(join(src, 'urlhaus.txt'), '0.0.0.0 malware.test\n', 'utf8')),
    ]);
    const older = new Date('2024-01-02T03:04:05Z');
    await utimes(domainsB, older, older);
    await utimes(easylistB, older, older);

    await runPackager(srcA, ['--out-dir', outA, '--git-sha', FIXED_SHA]);
    await runPackager(srcB, ['--out-dir', outB, '--git-sha', FIXED_SHA]);

    const pkg = JSON.parse(await readFile(resolve(REPO_ROOT, 'package.json'), 'utf8'));
    const base = `quietpage-${pkg.version}-${FIXED_SHA.slice(0, 7)}`;

    const [zipA, zipB, metaA, metaB, sumA, sumB, reportA, reportB] = await Promise.all([
      readFile(join(outA, `${base}.zip`)),
      readFile(join(outB, `${base}.zip`)),
      readFile(join(outA, `${base}.metadata.json`), 'utf8'),
      readFile(join(outB, `${base}.metadata.json`), 'utf8'),
      readFile(join(outA, `${base}.sha256`), 'utf8'),
      readFile(join(outB, `${base}.sha256`), 'utf8'),
      readFile(join(outA, `${base}.report.json`), 'utf8'),
      readFile(join(outB, `${base}.report.json`), 'utf8'),
    ]);

    assert.equal(sha256(zipA), sha256(zipB));
    assert.deepEqual(zipA, zipB);
    assert.equal(metaA, metaB);
    assert.equal(sumA, sumB);

    const parsedZip = readZip(zipA);
    assert.deepEqual(
      parsedZip.map((e) => e.name),
      [
        '_locales/en/messages.json',
        '_locales/zh_CN/messages.json',
        'amazon_au.css',
        'anti_ad.json',
        'background.js',
        'blocked.html',
        'blocked.js',
        'cosmetic.js',
        'custom-rules.js',
        'easylist.json',
        'easylist_china.json',
        'easyprivacy.json',
        'i18n.js',
        'lists.js',
        'manifest.json',
        'msn.js',
        'options.html',
        'options.js',
        'pause-sync.js',
        'popup.html',
        'popup.js',
        'selector.js',
        'settings.js',
        'strict.js',
        'strict/urlhaus.json',
        'tracking_params.json',
        'trademe.css',
      ],
    );

    // Volatile absolute paths and timestamps stay in external report, never in deterministic metadata
    assert.equal(metaA.includes(tmp), false);
    const parsedReportA = JSON.parse(reportA);
    const parsedReportB = JSON.parse(reportB);
    assert.equal(parsedReportA.outDir, outA);
    assert.equal(parsedReportB.outDir, outB);
    assert.ok(parsedReportA.generatedAt);

    // The Firefox package has the same files; only the manifest differs.
    const outF = join(tmp, 'out-firefox');
    await runPackager(srcA, ['--out-dir', outF, '--git-sha', FIXED_SHA, '--target', 'firefox']);
    const firefoxZip = readZip(await readFile(join(outF, `quietpage-${pkg.version}-firefox-${FIXED_SHA.slice(0, 7)}.zip`)));
    assert.deepEqual(firefoxZip.map((e) => e.name), parsedZip.map((e) => e.name));
    const firefoxManifest = JSON.parse(firefoxZip.find((e) => e.name === 'manifest.json').data.toString('utf8'));
    assert.deepEqual(firefoxManifest.background, { scripts: ['background.js'], type: 'module' });
    assert.ok(firefoxManifest.browser_specific_settings.gecko.id);
    for (const entry of firefoxZip.filter((e) => e.name !== 'manifest.json')) {
      assert.deepEqual(entry.data, parsedZip.find((e) => e.name === entry.name).data, entry.name);
    }
  });

  it('excludes browser-generated _metadata from ZIP and rejects bad inputs, missing files, and extra files while preserving prior good output', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'quietpage-pkg-neg-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));

    const domainsPath = join(tmp, 'domains.txt');
    const easylistPath = join(tmp, 'easylist.txt');
    const buildDir = join(tmp, 'reusable-dist');
    const outDir = join(tmp, 'out');
    await writeFile(domainsPath, FIXED_DOMAINS, 'utf8');
    await writeFile(easylistPath, FIXED_EASYLIST, 'utf8');

    const pkg = JSON.parse(await readFile(resolve(REPO_ROOT, 'package.json'), 'utf8'));
    const base = `quietpage-${pkg.version}-${FIXED_SHA.slice(0, 7)}`;

    // 1. Produce an initial known-good candidate package
    await execFileAsync(
      process.execPath,
      [
        PACKAGER_SCRIPT,
        '--out-dir',
        outDir,
        '--build-dir',
        buildDir,
        '--domains',
        domainsPath,
        '--domains',
        easylistPath,
        '--git-sha',
        FIXED_SHA,
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, CARGO_NET_OFFLINE: 'true', CARGO_TARGET_DIR },
      },
    );

    const goodZipPath = join(outDir, `${base}.zip`);
    const goodZipBytes = await readFile(goodZipPath);
    const goodZipHash = sha256(goodZipBytes);

    // 2. Place browser-generated _metadata into buildDir and package via --from-dist -> succeeds, excludes _metadata, same ZIP hash
    const rulesetDir = join(buildDir, '_metadata', 'generated_indexed_rulesets');
    await mkdir(rulesetDir, { recursive: true });
    await writeFile(join(rulesetDir, '_ruleset1'), Buffer.from([0xde, 0xad, 0xbe, 0xef]));

    const outMeta = join(tmp, 'out-with-metadata');
    await execFileAsync(
      process.execPath,
      [
        PACKAGER_SCRIPT,
        '--out-dir',
        outMeta,
        '--from-dist',
        buildDir,
        '--domains',
        domainsPath,
        '--domains',
        easylistPath,
        '--git-sha',
        FIXED_SHA,
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, CARGO_NET_OFFLINE: 'true', CARGO_TARGET_DIR },
      },
    );

    const metaZipBytes = await readFile(join(outMeta, `${base}.zip`));
    assert.equal(sha256(metaZipBytes), goodZipHash);
    const metaZipEntries = readZip(metaZipBytes).map((e) => e.name);
    assert.equal(metaZipEntries.some((n) => n.includes('_metadata')), false);
    const metaReport = JSON.parse(await readFile(join(outMeta, `${base}.report.json`), 'utf8'));
    assert.deepEqual(metaReport.buildSource.excludedMetadataFiles, [
      '_metadata/generated_indexed_rulesets/_ruleset1',
    ]);

    // 3. Failure case A: missing input list -> exit 2, previous good ZIP preserved
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          PACKAGER_SCRIPT,
          '--out-dir',
          outDir,
          '--domains',
          join(tmp, 'missing-domains.txt'),
          '--git-sha',
          FIXED_SHA,
        ],
        { cwd: REPO_ROOT, env: { ...process.env, CARGO_NET_OFFLINE: 'true', CARGO_TARGET_DIR } },
      ),
      (err) => err.code === EXIT_CODES.INPUT_ERROR,
    );
    assert.equal(sha256(await readFile(goodZipPath)), goodZipHash);

    // 4. Failure case B: malformed domain input -> exit 3, previous good ZIP preserved
    const badDomainsPath = join(tmp, 'bad-domains.txt');
    await writeFile(badDomainsPath, '#TOTAL_LINES=5\n*.not-a-valid-domain\n', 'utf8');
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          PACKAGER_SCRIPT,
          '--out-dir',
          outDir,
          '--domains',
          badDomainsPath,
          '--domains',
          easylistPath,
          '--git-sha',
          FIXED_SHA,
        ],
        { cwd: REPO_ROOT, env: { ...process.env, CARGO_NET_OFFLINE: 'true', CARGO_TARGET_DIR } },
      ),
      (err) => err.code === EXIT_CODES.BUILD_FAILED,
    );
    assert.equal(sha256(await readFile(goodZipPath)), goodZipHash);

    // 5. Failure case C: missing single resource (delete msn.js) -> exit 4, previous good ZIP preserved
    const brokenDist = join(tmp, 'broken-dist-missing');
    await cp(buildDir, brokenDist, { recursive: true });
    await rm(join(brokenDist, 'msn.js'));
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          PACKAGER_SCRIPT,
          '--out-dir',
          outDir,
          '--from-dist',
          brokenDist,
          '--domains',
          domainsPath,
          '--domains',
          easylistPath,
          '--git-sha',
          FIXED_SHA,
        ],
        { cwd: REPO_ROOT, env: { ...process.env, CARGO_NET_OFFLINE: 'true', CARGO_TARGET_DIR } },
      ),
      (err) => err.code === EXIT_CODES.BUDGET_FAILED,
    );
    assert.equal(sha256(await readFile(goodZipPath)), goodZipHash);

    // 6. Failure case D: unexpected extra file (debug.log) in dist -> exit 4, previous good ZIP preserved
    const extraDist = join(tmp, 'broken-dist-extra');
    await cp(buildDir, extraDist, { recursive: true });
    await writeFile(join(extraDist, 'debug.log'), 'trace\n');
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          PACKAGER_SCRIPT,
          '--out-dir',
          outDir,
          '--from-dist',
          extraDist,
          '--domains',
          domainsPath,
          '--domains',
          easylistPath,
          '--git-sha',
          FIXED_SHA,
        ],
        { cwd: REPO_ROOT, env: { ...process.env, CARGO_NET_OFFLINE: 'true', CARGO_TARGET_DIR } },
      ),
      (err) => err.code === EXIT_CODES.BUDGET_FAILED,
    );
    assert.equal(sha256(await readFile(goodZipPath)), goodZipHash);
    assert.equal((await stat(goodZipPath)).size, goodZipBytes.length);
  });

  it('detects conflicting target directory before writing on first run and on repackage without leaving leftovers', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'quietpage-pkg-conflict-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));

    const domainsV1 = join(tmp, 'domains-v1.txt');
    const domainsV2 = join(tmp, 'domains-v2.txt');
    const easylistPath = join(tmp, 'easylist.txt');
    await writeFile(domainsV1, FIXED_DOMAINS, 'utf8');
    await writeFile(domainsV2, '#TOTAL_LINES=2\nads.alpha.test\nother.delta.test\n', 'utf8');
    await writeFile(easylistPath, FIXED_EASYLIST, 'utf8');

    // 1. First delivery with pre-existing directory check.metadata.json -> exit 5, no check.zip or temp files left
    const firstOut = join(tmp, 'first-out');
    await mkdir(join(firstOut, 'check.metadata.json'), { recursive: true });
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          PACKAGER_SCRIPT,
          '--out-dir',
          firstOut,
          '--name',
          'check',
          '--domains',
          domainsV1,
          '--domains',
          easylistPath,
          '--git-sha',
          FIXED_SHA,
        ],
        { cwd: REPO_ROOT, env: { ...process.env, CARGO_NET_OFFLINE: 'true', CARGO_TARGET_DIR } },
      ),
      (err) => err.code === EXIT_CODES.PACKAGE_FAILED && /Target path conflict/.test(err.stderr),
    );
    assert.deepEqual(await readdir(firstOut), ['check.metadata.json']);

    // 2. Repackage failure when check.report.json becomes a conflicting directory -> exit 5, old ZIP/sha256/metadata preserved byte-for-byte
    const repackOut = join(tmp, 'repack-out');
    await execFileAsync(
      process.execPath,
      [
        PACKAGER_SCRIPT,
        '--out-dir',
        repackOut,
        '--name',
        'check',
        '--domains',
        domainsV1,
        '--domains',
        easylistPath,
        '--git-sha',
        FIXED_SHA,
      ],
      { cwd: REPO_ROOT, env: { ...process.env, CARGO_NET_OFFLINE: 'true', CARGO_TARGET_DIR } },
    );

    const oldZip = await readFile(join(repackOut, 'check.zip'));
    const oldSha = await readFile(join(repackOut, 'check.sha256'));
    const oldMeta = await readFile(join(repackOut, 'check.metadata.json'));

    await rm(join(repackOut, 'check.report.json'));
    await mkdir(join(repackOut, 'check.report.json'));

    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          PACKAGER_SCRIPT,
          '--out-dir',
          repackOut,
          '--name',
          'check',
          '--domains',
          domainsV2,
          '--domains',
          easylistPath,
          '--git-sha',
          FIXED_SHA,
        ],
        { cwd: REPO_ROOT, env: { ...process.env, CARGO_NET_OFFLINE: 'true', CARGO_TARGET_DIR } },
      ),
      (err) => err.code === EXIT_CODES.PACKAGE_FAILED && /Target path conflict/.test(err.stderr),
    );

    assert.deepEqual(await readFile(join(repackOut, 'check.zip')), oldZip);
    assert.deepEqual(await readFile(join(repackOut, 'check.sha256')), oldSha);
    assert.deepEqual(await readFile(join(repackOut, 'check.metadata.json')), oldMeta);
    assert.deepEqual(
      (await readdir(repackOut)).sort(),
      ['check.metadata.json', 'check.report.json', 'check.sha256', 'check.zip'],
    );
  });

  it('rolls back mid-delivery promotion failures cleanly on both first delivery and repackage', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'quietpage-pkg-midfail-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));

    const stageNew = join(tmp, 'stage-new');
    await mkdir(stageNew, { recursive: true });
    const newContents = {
      'check.zip': Buffer.from('NEW-ZIP-BYTES-V2'),
      'check.metadata.json': Buffer.from('{"version":"new"}\n'),
      'check.sha256': Buffer.from('new-sha256  check.zip\n'),
      'check.report.json': Buffer.from('{"run":"new"}\n'),
    };
    const stagedFiles = [];
    for (const [fileName, data] of Object.entries(newContents)) {
      const stagedPath = join(stageNew, fileName);
      await writeFile(stagedPath, data);
      stagedFiles.push({ fileName, stagedPath });
    }

    // 1. First delivery fails on 3rd promote after check.zip and check.metadata.json were already renamed into place
    const firstOut = join(tmp, 'first-midfail');
    await mkdir(firstOut, { recursive: true });
    let firstPromotes = 0;
    await assert.rejects(
      deliverArtifactsSafely(firstOut, stagedFiles, {
        rename: async (src, dst) => {
          if (src.includes('.tmp-')) {
            firstPromotes += 1;
            if (firstPromotes === 3) {
              const err = new Error('Simulated mid-delivery EPERM on check.sha256');
              err.code = 'EPERM';
              throw err;
            }
          }
          return rename(src, dst);
        },
      }),
      (err) => err.exitCode === EXIT_CODES.PACKAGE_FAILED && /Simulated mid-delivery EPERM/.test(err.message),
    );
    assert.equal(firstPromotes, 3);
    assert.deepEqual(await readdir(firstOut), []);

    // 2. Repackage fails on 3rd promote after check.zip and check.metadata.json were overwritten with new bytes
    const repackOut = join(tmp, 'repack-midfail');
    await mkdir(repackOut, { recursive: true });
    const oldContents = {
      'check.zip': Buffer.from('OLD-ZIP-BYTES-V1'),
      'check.metadata.json': Buffer.from('{"version":"old"}\n'),
      'check.sha256': Buffer.from('old-sha256  check.zip\n'),
      'check.report.json': Buffer.from('{"run":"old"}\n'),
    };
    for (const [fileName, data] of Object.entries(oldContents)) {
      await writeFile(join(repackOut, fileName), data);
    }

    let repackPromotes = 0;
    let sawOverwrittenZipMidFlight = false;
    await assert.rejects(
      deliverArtifactsSafely(repackOut, stagedFiles, {
        rename: async (src, dst) => {
          if (src.includes('.tmp-')) {
            repackPromotes += 1;
            if (repackPromotes === 3) {
              // Confirm check.zip was genuinely overwritten on disk before the failure triggers rollback
              sawOverwrittenZipMidFlight = (await readFile(join(repackOut, 'check.zip'))).equals(
                newContents['check.zip'],
              );
              const err = new Error('Simulated repackage EPERM on check.sha256');
              err.code = 'EPERM';
              throw err;
            }
          }
          return rename(src, dst);
        },
      }),
      (err) => err.exitCode === EXIT_CODES.PACKAGE_FAILED && /Simulated repackage EPERM/.test(err.message),
    );
    assert.equal(sawOverwrittenZipMidFlight, true);
    assert.deepEqual(
      (await readdir(repackOut)).sort(),
      ['check.metadata.json', 'check.report.json', 'check.sha256', 'check.zip'],
    );
    for (const [fileName, expectedOld] of Object.entries(oldContents)) {
      assert.deepEqual(
        await readFile(join(repackOut, fileName)),
        expectedOld,
        `${fileName} was not restored byte-for-byte after mid-delivery rollback`,
      );
    }
  });

  it('keeps all four newly delivered files and reports leftover backup path when post-commit backup cleanup fails', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'quietpage-pkg-bakfail-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));

    const outDir = join(tmp, 'out');
    const stageDir = join(tmp, 'stage');
    await mkdir(outDir, { recursive: true });
    await mkdir(stageDir, { recursive: true });

    const oldContents = {
      'check.zip': Buffer.from('OLD-ZIP-BYTES-V1'),
      'check.metadata.json': Buffer.from('{"version":"old"}\n'),
      'check.sha256': Buffer.from('old-sha256  check.zip\n'),
      'check.report.json': Buffer.from('{"run":"old"}\n'),
    };
    const newContents = {
      'check.zip': Buffer.from('NEW-ZIP-BYTES-V2'),
      'check.metadata.json': Buffer.from('{"version":"new"}\n'),
      'check.sha256': Buffer.from('new-sha256  check.zip\n'),
      'check.report.json': Buffer.from('{"run":"new"}\n'),
    };

    const stagedFiles = [];
    for (const [fileName, oldData] of Object.entries(oldContents)) {
      await writeFile(join(outDir, fileName), oldData);
      const stagedPath = join(stageDir, fileName);
      await writeFile(stagedPath, newContents[fileName]);
      stagedFiles.push({ fileName, stagedPath });
    }

    let bakRmCount = 0;
    let failedBackupPath = null;
    const warnings = [];
    const result = await deliverArtifactsSafely(outDir, stagedFiles, {
      rm: async (target, opts) => {
        if (String(target).includes('.bak-')) {
          bakRmCount += 1;
          if (bakRmCount === 2) {
            failedBackupPath = String(target);
            const err = new Error(`Simulated EPERM removing backup ${target}`);
            err.code = 'EPERM';
            throw err;
          }
        }
        return rm(target, opts);
      },
      warn: (msg) => warnings.push(msg),
    });

    assert.equal(bakRmCount, 4);
    assert.ok(failedBackupPath && failedBackupPath.includes('.check.metadata.json.bak-'));
    assert.deepEqual(result.leftoverBackups, [failedBackupPath]);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(failedBackupPath));

    // All four newly delivered files must remain byte-for-byte intact (especially check.zip), plus only the 1 undeleted .bak file
    for (const [fileName, expectedNew] of Object.entries(newContents)) {
      assert.deepEqual(
        await readFile(join(outDir, fileName)),
        expectedNew,
        `${fileName} must preserve newly delivered bytes when post-commit backup cleanup fails`,
      );
    }
    const remaining = (await readdir(outDir)).sort();
    assert.equal(remaining.length, 5);
    assert.equal(remaining.filter((name) => name.includes('.bak-')).length, 1);
    assert.equal(remaining.some((name) => name.includes('.tmp-')), false);
  });
});
