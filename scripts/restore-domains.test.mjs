import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  ANTI_AD,
  EASYLIST_COMMIT,
  EASYLIST_LIVE_URL,
  EASYLIST_PARTS,
  LISTS_LOCK,
  deliverFilesSafely,
  downloadBytes,
  fetchAndVerifySnapshots,
  main,
  restoreDomains,
} from './restore-domains.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT_PATH = resolve(REPO_ROOT, 'scripts/restore-domains.mjs');
const SCRIPT_URL = pathToFileURL(SCRIPT_PATH).href;

function cleanupTempDir(dir) {
  return rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function makeFixtureSet(tag) {
  const antiAdBytes = Buffer.from(`# anti-AD fixture ${tag}\nads.${tag}.test\ntracker.${tag}.test\n`, 'utf8');
  const antiAd = {
    url: `https://fixture.invalid/${tag}/anti-ad-domains.txt`,
    sha256: sha256Hex(antiAdBytes),
  };

  const easyListCommit = `commit-${tag}`;
  const easyListBaseUrl = `https://fixture.invalid/${tag}/easylist/${easyListCommit}`;
  const easyListLiveUrl = `https://fixture.invalid/${tag}/live/easylist.txt`;

  const partSpecs = [
    ['easylist/easylist_adservers.txt', `||adserver.${tag}.test^\n`],
    ['easylist/easylist_thirdparty.txt', `||thirdparty.${tag}.test^$third-party\n`],
    ['easylist/easylist_allowlist.txt', `@@||allow.${tag}.test^\n`],
  ];

  const responses = new Map([[antiAd.url, antiAdBytes]]);
  const easyListParts = partSpecs.map(([relPath, content]) => {
    const buf = Buffer.from(content, 'utf8');
    responses.set(`${easyListBaseUrl}/${relPath}`, buf);
    return [relPath, sha256Hex(buf)];
  });

  const liveEasyListBytes = Buffer.from(
    `[Adblock Plus 2.0]\n! Title: Live EasyList ${tag}\n||live-ad.${tag}.test^\n`,
    'utf8',
  );
  responses.set(easyListLiveUrl, liveEasyListBytes);

  const expectedSnapshotEasyList = Buffer.from(
    `[Adblock Plus 2.0]\n! Title: EasyList\n! Source: ${easyListLiveUrl}\n! Commit: ${easyListCommit}\n` +
      partSpecs.map(([relPath, content]) => `! *** easylist:${relPath} ***\n${content}`).join('\n'),
    'utf8',
  );

  function createFetchBytes(overrides = new Map()) {
    const requestedUrls = [];
    const fetchBytes = async (url) => {
      requestedUrls.push(url);
      if (overrides.has(url)) {
        const override = overrides.get(url);
        if (typeof override === 'function') return override(url);
        if (override instanceof Error) throw override;
        return override;
      }
      if (!responses.has(url)) {
        throw new Error(`Unexpected URL in fixture: ${url}`);
      }
      return responses.get(url);
    };
    return { fetchBytes, requestedUrls };
  }

  return {
    antiAd,
    antiAdBytes,
    easyListCommit,
    easyListBaseUrl,
    easyListLiveUrl,
    easyListParts,
    liveEasyListBytes,
    expectedSnapshotEasyList,
    partUrls: partSpecs.map(([relPath]) => `${easyListBaseUrl}/${relPath}`),
    createFetchBytes,
  };
}

function makeDeps(fixture, extra = {}) {
  const logs = [];
  const errors = [];
  const exitCodes = [];
  const { fetchBytes, requestedUrls } = extra.fetchBytes
    ? { fetchBytes: extra.fetchBytes, requestedUrls: [] }
    : fixture.createFetchBytes(extra.overrides);

  return {
    logs,
    errors,
    exitCodes,
    requestedUrls,
    deps: {
      fetchBytes,
      antiAd: fixture.antiAd,
      easyListCommit: fixture.easyListCommit,
      easyListBaseUrl: fixture.easyListBaseUrl,
      easyListLiveUrl: fixture.easyListLiveUrl,
      easyListParts: fixture.easyListParts,
      fsOps: extra.fsOps,
      log: (...args) => logs.push(args.join(' ')),
      error: (...args) => errors.push(args.join(' ')),
      setExitCode: (code) => exitCodes.push(code),
    },
  };
}

describe('restore-domains atomic delivery', () => {
  it('restores first-time snapshots in both default and --live-easylist modes', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'quietpage-restore-first-'));
    t.after(() => cleanupTempDir(tmp));

    // 1. Default pinned snapshot mode into a not-yet-created nested directory
    const snapshotDir = join(tmp, 'nested', 'snapshot-out');
    const v1 = makeFixtureSet('v1');
    const run1 = makeDeps(v1);
    const res1 = await main(['--out-dir', snapshotDir], run1.deps);

    assert.equal(res1.ok, true);
    assert.deepEqual(run1.exitCodes, []);
    assert.deepEqual(run1.errors, []);
    assert.deepEqual(run1.logs, [
      'Restored verified anti-AD snapshot',
      'Restored verified EasyList snapshot',
    ]);
    assert.deepEqual((await readdir(snapshotDir)).sort(), ['domains.txt', 'easylist.txt']);
    assert.deepEqual(await readFile(join(snapshotDir, 'domains.txt')), v1.antiAdBytes);
    assert.deepEqual(await readFile(join(snapshotDir, 'easylist.txt')), v1.expectedSnapshotEasyList);

    // 2. --live-easylist mode into a fresh directory
    const liveDir = join(tmp, 'live-out');
    const v2 = makeFixtureSet('v2');
    const run2 = makeDeps(v2);
    const res2 = await main(['--out-dir', liveDir, '--live-easylist'], run2.deps);

    assert.equal(res2.ok, true);
    assert.deepEqual(run2.exitCodes, []);
    assert.deepEqual(run2.logs, [
      'Restored verified anti-AD snapshot',
      `Downloaded live EasyList from ${v2.easyListLiveUrl}`,
    ]);
    assert.deepEqual((await readdir(liveDir)).sort(), ['domains.txt', 'easylist.txt']);
    assert.deepEqual(await readFile(join(liveDir, 'domains.txt')), v2.antiAdBytes);
    assert.deepEqual(await readFile(join(liveDir, 'easylist.txt')), v2.liveEasyListBytes);
  });

  it('overwrites an existing snapshot cleanly in both default and --live-easylist modes', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'quietpage-restore-overwrite-'));
    t.after(() => cleanupTempDir(tmp));

    const v1 = makeFixtureSet('v1');
    const v2 = makeFixtureSet('v2');
    const v3 = makeFixtureSet('v3');

    await writeFile(join(tmp, 'domains.txt'), v1.antiAdBytes);
    await writeFile(join(tmp, 'easylist.txt'), v1.expectedSnapshotEasyList);

    // Overwrite V1 -> V2 (pinned snapshot)
    const run2 = makeDeps(v2);
    const res2 = await main(['--out-dir', tmp], run2.deps);
    assert.equal(res2.ok, true);
    assert.deepEqual((await readdir(tmp)).sort(), ['domains.txt', 'easylist.txt']);
    assert.deepEqual(await readFile(join(tmp, 'domains.txt')), v2.antiAdBytes);
    assert.deepEqual(await readFile(join(tmp, 'easylist.txt')), v2.expectedSnapshotEasyList);

    // Overwrite V2 -> V3 (--live-easylist)
    const run3 = makeDeps(v3);
    const res3 = await main(['--out-dir', tmp, '--live-easylist'], run3.deps);
    assert.equal(res3.ok, true);
    assert.deepEqual((await readdir(tmp)).sort(), ['domains.txt', 'easylist.txt']);
    assert.deepEqual(await readFile(join(tmp, 'domains.txt')), v3.antiAdBytes);
    assert.deepEqual(await readFile(join(tmp, 'easylist.txt')), v3.liveEasyListBytes);
  });

  it('preserves existing snapshot byte-for-byte when download or verification fails after anti-AD succeeds, and succeeds on retry', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'quietpage-restore-fetchfail-'));
    t.after(() => cleanupTempDir(tmp));

    const oldSnap = makeFixtureSet('old');
    const newSnap = makeFixtureSet('new');

    await writeFile(join(tmp, 'domains.txt'), oldSnap.antiAdBytes);
    await writeFile(join(tmp, 'easylist.txt'), oldSnap.expectedSnapshotEasyList);

    const assertOldSnapshotIntact = async () => {
      assert.deepEqual((await readdir(tmp)).sort(), ['domains.txt', 'easylist.txt']);
      assert.deepEqual(await readFile(join(tmp, 'domains.txt')), oldSnap.antiAdBytes);
      assert.deepEqual(await readFile(join(tmp, 'easylist.txt')), oldSnap.expectedSnapshotEasyList);
    };

    // Case 1: anti-AD digest mismatch
    const badAntiAd = makeDeps(newSnap, {
      overrides: new Map([[newSnap.antiAd.url, Buffer.from('corrupted anti-AD\n')]]),
    });
    const res1 = await main(['--out-dir', tmp], badAntiAd.deps);
    assert.equal(res1.ok, false);
    assert.deepEqual(badAntiAd.exitCodes, [1]);
    assert.deepEqual(badAntiAd.logs, []);
    assert.match(badAntiAd.errors[0], /Snapshot digest mismatch for anti-ad-domains\.txt/);
    await assertOldSnapshotIntact();

    // Case 2: anti-AD succeeds, 2nd EasyList part fails download (HTTP 503)
    const downloadFail = makeDeps(newSnap, {
      overrides: new Map([[newSnap.partUrls[1], new Error(`Download failed (503): ${newSnap.partUrls[1]}`)]]),
    });
    const res2 = await main(['--out-dir', tmp], downloadFail.deps);
    assert.equal(res2.ok, false);
    assert.deepEqual(downloadFail.exitCodes, [1]);
    assert.deepEqual(downloadFail.logs, []);
    assert.match(downloadFail.errors[0], /Download failed \(503\)/);
    assert.equal(downloadFail.requestedUrls[0], newSnap.antiAd.url);
    await assertOldSnapshotIntact();

    // Case 3: anti-AD succeeds, 3rd EasyList part fails SHA-256 verification
    const digestFail = makeDeps(newSnap, {
      overrides: new Map([[newSnap.partUrls[2], Buffer.from('tampered allowlist\n')]]),
    });
    const res3 = await main(['--out-dir', tmp], digestFail.deps);
    assert.equal(res3.ok, false);
    assert.deepEqual(digestFail.exitCodes, [1]);
    assert.deepEqual(digestFail.logs, []);
    assert.match(digestFail.errors[0], /Snapshot digest mismatch for easylist\/easylist_allowlist\.txt/);
    await assertOldSnapshotIntact();

    // Case 4: --live-easylist where anti-AD succeeds, live EasyList has unexpected header
    const badLiveHeader = makeDeps(newSnap, {
      overrides: new Map([[newSnap.easyListLiveUrl, Buffer.from('<html>maintenance</html>\n')]]),
    });
    const res4 = await main(['--out-dir', tmp, '--live-easylist'], badLiveHeader.deps);
    assert.equal(res4.ok, false);
    assert.deepEqual(badLiveHeader.exitCodes, [1]);
    assert.deepEqual(badLiveHeader.logs, []);
    assert.match(badLiveHeader.errors[0], /Unexpected EasyList header/);
    await assertOldSnapshotIntact();

    // Case 5: --live-easylist where anti-AD succeeds, live EasyList download fails
    const liveDownloadFail = makeDeps(newSnap, {
      overrides: new Map([[newSnap.easyListLiveUrl, new Error('Download timed out: live')]]),
    });
    const res5 = await main(['--out-dir', tmp, '--live-easylist'], liveDownloadFail.deps);
    assert.equal(res5.ok, false);
    assert.deepEqual(liveDownloadFail.exitCodes, [1]);
    assert.deepEqual(liveDownloadFail.logs, []);
    assert.match(liveDownloadFail.errors[0], /Download timed out/);
    await assertOldSnapshotIntact();

    // Case 6: First restore into empty dir fails after anti-AD succeeds -> leaves empty dir
    const emptyDir = join(tmp, 'empty-first-fail');
    await mkdir(emptyDir, { recursive: true });
    const firstFail = makeDeps(newSnap, {
      overrides: new Map([[newSnap.partUrls[0], Buffer.from('corrupt part 0\n')]]),
    });
    const resEmpty = await main(['--out-dir', emptyDir], firstFail.deps);
    assert.equal(resEmpty.ok, false);
    assert.deepEqual(await readdir(emptyDir), []);

    // Case 7: Retry with healthy inputs succeeds cleanly
    const retry = makeDeps(newSnap);
    const resRetry = await main(['--out-dir', tmp], retry.deps);
    assert.equal(resRetry.ok, true);
    assert.deepEqual(retry.exitCodes, []);
    assert.deepEqual((await readdir(tmp)).sort(), ['domains.txt', 'easylist.txt', 'empty-first-fail']);
    assert.deepEqual(await readFile(join(tmp, 'domains.txt')), newSnap.antiAdBytes);
    assert.deepEqual(await readFile(join(tmp, 'easylist.txt')), newSnap.expectedSnapshotEasyList);
  });

  it('rolls back cleanly when writing or promoting the second file (easylist.txt) fails on first restore and overwrite, and succeeds on retry', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'quietpage-restore-2ndfail-'));
    t.after(() => cleanupTempDir(tmp));

    const oldSnap = makeFixtureSet('old');
    const newSnap = makeFixtureSet('new');

    // A. Pre-write conflict: easylist.txt is a directory on overwrite -> domains.txt never modified
    const conflictDir = join(tmp, 'conflict-overwrite');
    await mkdir(join(conflictDir, 'easylist.txt'), { recursive: true });
    await writeFile(join(conflictDir, 'domains.txt'), oldSnap.antiAdBytes);
    const conflictRun = makeDeps(newSnap);
    const conflictRes = await main(['--out-dir', conflictDir], conflictRun.deps);
    assert.equal(conflictRes.ok, false);
    assert.match(conflictRun.errors[0], /Target path conflict/);
    assert.deepEqual(await readFile(join(conflictDir, 'domains.txt')), oldSnap.antiAdBytes);
    assert.deepEqual((await readdir(conflictDir)).sort(), ['domains.txt', 'easylist.txt']);

    // B. Mid-staging failure: writing 2nd temp file fails after partially creating it
    const stageFailDir = join(tmp, 'stage-fail-overwrite');
    await mkdir(stageFailDir, { recursive: true });
    await writeFile(join(stageFailDir, 'domains.txt'), oldSnap.antiAdBytes);
    await writeFile(join(stageFailDir, 'easylist.txt'), oldSnap.expectedSnapshotEasyList);
    let tempWrites = 0;
    const stageFailRun = makeDeps(newSnap, {
      fsOps: {
        writeFile: async (target, data) => {
          tempWrites += 1;
          if (tempWrites === 2) {
            await writeFile(target, Buffer.from('partial-temp-bytes'));
            const err = new Error('Simulated ENOSPC writing .easylist.txt.tmp');
            err.code = 'ENOSPC';
            throw err;
          }
          return writeFile(target, data);
        },
      },
    });
    const stageFailRes = await main(['--out-dir', stageFailDir], stageFailRun.deps);
    assert.equal(stageFailRes.ok, false);
    assert.equal(tempWrites, 2);
    assert.match(stageFailRun.errors[0], /Simulated ENOSPC/);
    assert.deepEqual((await readdir(stageFailDir)).sort(), ['domains.txt', 'easylist.txt']);
    assert.deepEqual(await readFile(join(stageFailDir, 'domains.txt')), oldSnap.antiAdBytes);
    assert.deepEqual(await readFile(join(stageFailDir, 'easylist.txt')), oldSnap.expectedSnapshotEasyList);

    // C. Mid-promotion failure on the first restore: 2nd rename fails after domains.txt was already promoted
    const firstMidFailDir = join(tmp, 'first-mid-fail');
    await mkdir(firstMidFailDir, { recursive: true });
    let firstPromotes = 0;
    let sawFirstDomainsPromoted = false;
    const firstMidRun = makeDeps(newSnap, {
      fsOps: {
        rename: async (src, dst) => {
          if (String(src).includes('.tmp-')) {
            firstPromotes += 1;
            if (firstPromotes === 2) {
              sawFirstDomainsPromoted = (await readFile(join(firstMidFailDir, 'domains.txt'))).equals(
                newSnap.antiAdBytes,
              );
              const err = new Error('Simulated EPERM promoting easylist.txt on first restore');
              err.code = 'EPERM';
              throw err;
            }
          }
          return rename(src, dst);
        },
      },
    });
    const firstMidRes = await main(['--out-dir', firstMidFailDir], firstMidRun.deps);
    assert.equal(firstMidRes.ok, false);
    assert.equal(firstPromotes, 2);
    assert.equal(sawFirstDomainsPromoted, true);
    assert.deepEqual(firstMidRun.logs, []);
    assert.deepEqual(await readdir(firstMidFailDir), []);

    // Retry first restore cleanly -> succeeds
    const firstRetry = makeDeps(newSnap);
    const firstRetryRes = await main(['--out-dir', firstMidFailDir], firstRetry.deps);
    assert.equal(firstRetryRes.ok, true);
    assert.deepEqual((await readdir(firstMidFailDir)).sort(), ['domains.txt', 'easylist.txt']);
    assert.deepEqual(await readFile(join(firstMidFailDir, 'domains.txt')), newSnap.antiAdBytes);
    assert.deepEqual(await readFile(join(firstMidFailDir, 'easylist.txt')), newSnap.expectedSnapshotEasyList);

    // D. Mid-promotion failure on overwrite: 2nd rename fails after domains.txt was overwritten with new bytes
    const overwriteMidFailDir = join(tmp, 'overwrite-mid-fail');
    await mkdir(overwriteMidFailDir, { recursive: true });
    await writeFile(join(overwriteMidFailDir, 'domains.txt'), oldSnap.antiAdBytes);
    await writeFile(join(overwriteMidFailDir, 'easylist.txt'), oldSnap.expectedSnapshotEasyList);

    let overwritePromotes = 0;
    let sawOverwrittenDomainsMidFlight = false;
    const overwriteMidRun = makeDeps(newSnap, {
      fsOps: {
        rename: async (src, dst) => {
          if (String(src).includes('.tmp-')) {
            overwritePromotes += 1;
            if (overwritePromotes === 2) {
              sawOverwrittenDomainsMidFlight = (await readFile(join(overwriteMidFailDir, 'domains.txt'))).equals(
                newSnap.antiAdBytes,
              );
              const err = new Error('Simulated EPERM promoting easylist.txt on overwrite');
              err.code = 'EPERM';
              throw err;
            }
          }
          return rename(src, dst);
        },
      },
    });
    const overwriteMidRes = await main(['--out-dir', overwriteMidFailDir], overwriteMidRun.deps);
    assert.equal(overwriteMidRes.ok, false);
    assert.equal(overwritePromotes, 2);
    assert.equal(sawOverwrittenDomainsMidFlight, true);
    assert.deepEqual(overwriteMidRun.logs, []);
    assert.deepEqual((await readdir(overwriteMidFailDir)).sort(), ['domains.txt', 'easylist.txt']);
    assert.deepEqual(await readFile(join(overwriteMidFailDir, 'domains.txt')), oldSnap.antiAdBytes);
    assert.deepEqual(await readFile(join(overwriteMidFailDir, 'easylist.txt')), oldSnap.expectedSnapshotEasyList);

    // Retry overwrite after rollback -> succeeds cleanly
    const overwriteRetry = makeDeps(newSnap);
    const overwriteRetryRes = await main(['--out-dir', overwriteMidFailDir], overwriteRetry.deps);
    assert.equal(overwriteRetryRes.ok, true);
    assert.deepEqual((await readdir(overwriteMidFailDir)).sort(), ['domains.txt', 'easylist.txt']);
    assert.deepEqual(await readFile(join(overwriteMidFailDir, 'domains.txt')), newSnap.antiAdBytes);
    assert.deepEqual(await readFile(join(overwriteMidFailDir, 'easylist.txt')), newSnap.expectedSnapshotEasyList);
  });

  it('keeps newly committed files and warns when post-commit backup cleanup fails', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'quietpage-restore-bakfail-'));
    t.after(() => cleanupTempDir(tmp));

    const oldDomains = Buffer.from('old-domains\n');
    const oldEasyList = Buffer.from('[Adblock Plus 2.0]\n||old.example^\n');
    const newDomains = Buffer.from('new-domains\n');
    const newEasyList = Buffer.from('[Adblock Plus 2.0]\n||new.example^\n');

    await writeFile(join(tmp, 'domains.txt'), oldDomains);
    await writeFile(join(tmp, 'easylist.txt'), oldEasyList);

    let bakDeletes = 0;
    let failedBackup = null;
    const warnings = [];

    const result = await deliverFilesSafely(
      tmp,
      [
        { fileName: 'domains.txt', data: newDomains },
        { fileName: 'easylist.txt', data: newEasyList },
      ],
      {
        rm: async (target, opts) => {
          if (String(target).includes('.bak-')) {
            bakDeletes += 1;
            if (bakDeletes === 2) {
              failedBackup = String(target);
              const err = new Error(`Simulated EPERM removing backup ${target}`);
              err.code = 'EPERM';
              throw err;
            }
          }
          return rm(target, opts);
        },
        warn: (msg) => warnings.push(msg),
      },
    );

    assert.equal(bakDeletes, 2);
    assert.ok(failedBackup && failedBackup.includes('.easylist.txt.bak-'));
    assert.deepEqual(result.leftoverBackups, [failedBackup]);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(failedBackup));
    assert.deepEqual(await readFile(join(tmp, 'domains.txt')), newDomains);
    assert.deepEqual(await readFile(join(tmp, 'easylist.txt')), newEasyList);
    const remaining = await readdir(tmp);
    assert.equal(remaining.filter((name) => name.includes('.bak-')).length, 1);
    assert.equal(remaining.some((name) => name.includes('.tmp-')), false);
  });

  it('executes the real CLI entrypoint offline without modifying repository lists', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'quietpage-restore-cli-'));
    t.after(() => cleanupTempDir(tmp));

    // 1. --help exits 0 and documents --live-easylist
    const helpRes = await execFileAsync(process.execPath, [SCRIPT_PATH, '--help']);
    assert.match(helpRes.stdout, /--live-easylist/);
    assert.match(helpRes.stdout, /--out-dir/);

    // 2. Unknown flag exits 1 and preserves pre-existing files
    const outDir = join(tmp, 'target');
    await mkdir(outDir, { recursive: true });
    const oldDomains = Buffer.from('# old domains\nold.example\n');
    const oldEasyList = Buffer.from('[Adblock Plus 2.0]\n||old.example^\n');
    await writeFile(join(outDir, 'domains.txt'), oldDomains);
    await writeFile(join(outDir, 'easylist.txt'), oldEasyList);

    await assert.rejects(
      execFileAsync(process.execPath, [SCRIPT_PATH, '--out-dir', outDir, '--unknown-flag']),
      (err) => err.code === 1 && /ERROR:/.test(err.stderr),
    );
    assert.deepEqual(await readFile(join(outDir, 'domains.txt')), oldDomains);
    assert.deepEqual(await readFile(join(outDir, 'easylist.txt')), oldEasyList);

    // 3. Real CLI download path via mocked https.get (redirect -> 200 digest mismatch, and HTTP 503)
    const preloadPath = join(tmp, 'mock-https.mjs');
    await writeFile(
      preloadPath,
      [
        "import https from 'node:https';",
        "import { EventEmitter } from 'node:events';",
        'const mode = process.env.MOCK_HTTPS_MODE;',
        'https.get = function mockGet(url, _opts, cb) {',
        '  const req = new EventEmitter();',
        '  req.destroy = (err) => { if (err) req.emit("error", err); };',
        '  queueMicrotask(() => {',
        '    const res = new EventEmitter();',
        '    res.headers = {};',
        '    res.resume = () => {};',
        '    if (mode === "redirect-then-mismatch" && !String(url).includes("redirected=1")) {',
        '      res.statusCode = 302;',
        '      res.headers.location = String(url) + "?redirected=1";',
        '      cb(res);',
        '      res.emit("end");',
        '      return;',
        '    }',
        '    if (mode === "redirect-then-mismatch") {',
        '      res.statusCode = 200;',
        '      cb(res);',
        '      res.emit("data", Buffer.from("invalid-anti-ad-body\\n"));',
        '      res.emit("end");',
        '      return;',
        '    }',
        '    res.statusCode = 503;',
        '    cb(res);',
        '    res.emit("end");',
        '  });',
        '  return req;',
        '};',
      ].join('\n'),
      'utf8',
    );

    const preloadUrl = pathToFileURL(preloadPath).href;

    // 3a. HTTP 503 via normal CLI entrypoint
    await assert.rejects(
      execFileAsync(process.execPath, ['--import', preloadUrl, SCRIPT_PATH, '--out-dir', outDir], {
        env: { ...process.env, MOCK_HTTPS_MODE: '503' },
      }),
      (err) => err.code === 1 && /Download failed \(503\)/.test(err.stderr) && err.stdout === '',
    );
    assert.deepEqual(await readFile(join(outDir, 'domains.txt')), oldDomains);
    assert.deepEqual(await readFile(join(outDir, 'easylist.txt')), oldEasyList);
    assert.deepEqual((await readdir(outDir)).sort(), ['domains.txt', 'easylist.txt']);

    // 3b. 302 redirect followed -> real SHA-256 mismatch via normal CLI entrypoint
    await assert.rejects(
      execFileAsync(process.execPath, ['--import', preloadUrl, SCRIPT_PATH, '--out-dir', outDir], {
        env: { ...process.env, MOCK_HTTPS_MODE: 'redirect-then-mismatch' },
      }),
      (err) => err.code === 1 && /Snapshot digest mismatch for anti-ad-domains\.txt/.test(err.stderr) && err.stdout === '',
    );
    assert.deepEqual(await readFile(join(outDir, 'domains.txt')), oldDomains);
    assert.deepEqual(await readFile(join(outDir, 'easylist.txt')), oldEasyList);
    assert.deepEqual((await readdir(outDir)).sort(), ['domains.txt', 'easylist.txt']);

    // 4. Child-process execution of main() verifying real process exitCode=1 on EasyList failure after anti-AD succeeds,
    //    and real process exitCode=0 on retry
    const runnerPath = join(tmp, 'run-main.mjs');
    await writeFile(
      runnerPath,
      [
        "import { createHash } from 'node:crypto';",
        `import { main } from ${JSON.stringify(SCRIPT_URL)};`,
        'const sha = (b) => createHash("sha256").update(b).digest("hex");',
        'const antiAdBytes = Buffer.from("# fixed cli anti-AD\\nads.cli.test\\n");',
        'const partBytes = Buffer.from("||cli-ad.test^\\n");',
        'const failEasy = process.env.FAIL_EASYLIST === "1";',
        'const antiAd = { url: "https://fixture.invalid/anti-ad.txt", sha256: sha(antiAdBytes) };',
        'const easyListParts = [["easylist/part.txt", sha(partBytes)]];',
        'const fetchBytes = async (url) => {',
        '  if (url === antiAd.url) return antiAdBytes;',
        '  if (failEasy) return Buffer.from("corrupted-part\\n");',
        '  return partBytes;',
        '};',
        'await main(process.argv.slice(2), {',
        '  fetchBytes,',
        '  antiAd,',
        '  easyListCommit: "cli-fixed",',
        '  easyListBaseUrl: "https://fixture.invalid/el",',
        '  easyListLiveUrl: "https://fixture.invalid/live.txt",',
        '  easyListParts,',
        '});',
      ].join('\n'),
      'utf8',
    );

    await assert.rejects(
      execFileAsync(process.execPath, [runnerPath, '--out-dir', outDir], {
        env: { ...process.env, FAIL_EASYLIST: '1' },
      }),
      (err) =>
        err.code === 1 &&
        err.stdout === '' &&
        /Snapshot digest mismatch for easylist\/part\.txt/.test(err.stderr),
    );
    assert.deepEqual(await readFile(join(outDir, 'domains.txt')), oldDomains);
    assert.deepEqual(await readFile(join(outDir, 'easylist.txt')), oldEasyList);

    const retryRes = await execFileAsync(process.execPath, [runnerPath, '--out-dir', outDir], {
      env: { ...process.env, FAIL_EASYLIST: '0' },
    });
    assert.match(retryRes.stdout, /Restored verified anti-AD snapshot/);
    assert.match(retryRes.stdout, /Restored verified EasyList snapshot/);
    assert.equal((await readFile(join(outDir, 'domains.txt'), 'utf8')).includes('ads.cli.test'), true);
    assert.equal((await readFile(join(outDir, 'easylist.txt'), 'utf8')).includes('||cli-ad.test^'), true);
    assert.deepEqual((await readdir(outDir)).sort(), ['domains.txt', 'easylist.txt']);
  });

  it('takes the pinned upstream versions from lists.lock.json', () => {
    const antiAd = LISTS_LOCK.lists.find((list) => list.id === 'anti-ad');
    const easyList = LISTS_LOCK.lists.find((list) => list.id === 'easylist');
    assert.equal(
      ANTI_AD.url,
      `https://raw.githubusercontent.com/privacy-protection-tools/anti-AD/${antiAd.commit}/anti-ad-domains.txt`,
    );
    assert.equal(ANTI_AD.sha256, antiAd.files[0].sha256);
    assert.equal(EASYLIST_LIVE_URL, 'https://easylist.to/easylist/easylist.txt');
    assert.equal(EASYLIST_COMMIT, easyList.commit);
    assert.deepEqual(EASYLIST_PARTS.map(([path, sha256]) => ({ path, sha256 })), easyList.files);
    assert.equal(typeof restoreDomains, 'function');
  });

  it('restores every list in a lock: single files as is, several files behind a header', async () => {
    const sha = (text) => createHash('sha256').update(text).digest('hex');
    const files = {
      ['https://raw.test/o/plain/' + 'a'.repeat(40) + '/hosts.txt']: 'ads.test\n',
      ['https://raw.test/o/abp/' + 'b'.repeat(40) + '/x/one.txt']: '||one.test^\n',
      ['https://raw.test/o/abp/' + 'b'.repeat(40) + '/x/two.txt']: '||two.test^\n',
    };
    const lock = {
      lists: [
        { id: 'plain', name: 'Plain', repository: 'o/plain', license: 'MIT', defaultEnabled: true, commit: 'a'.repeat(40),
          output: 'plain.txt', files: [{ path: 'hosts.txt', sha256: sha('ads.test\n') }] },
        { id: 'abp', name: 'Abp', repository: 'o/abp', license: 'MIT', source: 'https://abp.test/list.txt', defaultEnabled: false,
          commit: 'b'.repeat(40), output: 'abp.txt',
          files: [{ path: 'x/one.txt', sha256: sha('||one.test^\n') }, { path: 'x/two.txt', sha256: sha('||two.test^\n') }] },
      ],
    };
    const fetchBytes = async (url) => Buffer.from(files[url]);
    const result = await fetchAndVerifySnapshots({ lock, fetchBytes, rawBase: 'https://raw.test' });
    assert.deepEqual(result.files.map((f) => [f.fileName, f.data.toString('utf8')]), [
      ['plain.txt', 'ads.test\n'],
      ['abp.txt', '[Adblock Plus 2.0]\n! Title: Abp\n! Source: https://abp.test/list.txt\n! Commit: ' + 'b'.repeat(40) + '\n' +
        '! *** abp:x/one.txt ***\n||one.test^\n\n! *** abp:x/two.txt ***\n||two.test^\n'],
    ]);
    files['https://raw.test/o/abp/' + 'b'.repeat(40) + '/x/two.txt'] = 'tampered\n';
    await assert.rejects(fetchAndVerifySnapshots({ lock, fetchBytes, rawBase: 'https://raw.test' }), /Snapshot digest mismatch for x\/two\.txt/);
  });
});

describe('downloadBytes', () => {
  const failing = (errors) => {
    const calls = [];
    const request = async (url) => {
      calls.push(url);
      const error = errors[calls.length - 1];
      if (error) throw error;
      return Buffer.from('ok');
    };
    return { calls, request };
  };
  const status = (statusCode) => Object.assign(new Error(`Download failed (${statusCode})`), { statusCode });

  it('tries again after a 503, a 429 and a network error', async () => {
    const { calls, request } = failing([status(503), status(429), new Error('socket hang up')]);
    assert.equal((await downloadBytes('https://raw.test/a', { delayMs: 1, request })).toString(), 'ok');
    assert.equal(calls.length, 4);
  });

  it('gives up after the last attempt', async () => {
    const { calls, request } = failing(Array(9).fill(status(503)));
    await assert.rejects(downloadBytes('https://raw.test/a', { attempts: 3, delayMs: 1, request }), /503/);
    assert.equal(calls.length, 3);
  });

  it('does not repeat a request the server refuses', async () => {
    const { calls, request } = failing([status(404)]);
    await assert.rejects(downloadBytes('https://raw.test/a', { delayMs: 1, request }), /404/);
    assert.equal(calls.length, 1);
  });
});
