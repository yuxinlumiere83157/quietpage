// Packages the candidate twice into independent temporary directories and requires the two
// ZIPs (and their reproducible metadata) to be byte-identical. Each run performs its own fresh
// production build via scripts/package-candidate.mjs, so this guards the whole
// build -> budget -> deterministic ZIP chain against nondeterminism.
//
// Usage: node scripts/check-reproducible.mjs [extra package-candidate options...]
// Exit codes: 0 identical, 1 mismatch, otherwise the failing package-candidate exit code.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packager = join(repoRoot, 'scripts', 'package-candidate.mjs');
const extraArgs = process.argv.slice(2);

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function packageOnce(outDir) {
  const result = spawnSync(process.execPath, [packager, '--out-dir', outDir, ...extraArgs], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw Object.assign(new Error(`package-candidate exited with ${result.status}`), {
      exitCode: result.status ?? 1,
    });
  }
  const files = await readdir(outDir);
  const zipName = files.find((f) => f.endsWith('.zip'));
  const metaName = files.find((f) => f.endsWith('.metadata.json'));
  if (!zipName || !metaName) throw new Error(`missing ZIP or metadata in ${outDir}: ${files.join(', ')}`);
  return {
    zipName,
    zip: await readFile(join(outDir, zipName)),
    metadata: await readFile(join(outDir, metaName)),
  };
}

const workDir = await mkdtemp(join(tmpdir(), 'quietpage-repro-'));
try {
  const a = await packageOnce(join(workDir, 'a'));
  const b = await packageOnce(join(workDir, 'b'));
  const zipEqual = a.zipName === b.zipName && a.zip.equals(b.zip);
  const metaEqual = a.metadata.equals(b.metadata);
  const lines = [
    `run A: ${a.zipName} ${a.zip.length} bytes sha256=${sha256Hex(a.zip)}`,
    `run B: ${b.zipName} ${b.zip.length} bytes sha256=${sha256Hex(b.zip)}`,
    `zip identical: ${zipEqual}; metadata identical: ${metaEqual}`,
  ];
  for (const line of lines) console.log(`check-reproducible: ${line}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Reproducible package (${process.platform})\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`,
    );
  }
  if (!zipEqual || !metaEqual) {
    console.error('check-reproducible: FAIL - two independent builds produced different output');
    process.exitCode = 1;
  } else {
    console.log('check-reproducible: PASS');
  }
} catch (err) {
  console.error(`check-reproducible: ERROR: ${err.message}`);
  process.exitCode = err.exitCode ?? 1;
} finally {
  await rm(workDir, { recursive: true, force: true });
}
