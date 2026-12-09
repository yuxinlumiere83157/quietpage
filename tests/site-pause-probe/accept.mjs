import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';

export const REQUIRED_SCENARIOS = [
  '1-baseline-all-active',
  '2-http-default-port-80',
  '3a-https-default-port-443',
  '3b-https-non-default-port',
  '3c-https-pause-two-resume-one',
  '4a-http-non-default-port',
  '5a-pause-two-origins-same-host',
  '5b-resume-one-of-two-origins',
  '5c-restart-after-partial-resume',
  '6a-midway-failure-rollback',
  '6b-midway-crash-reconcile',
];

function usage() {
  console.log(`Usage: node tests/site-pause-probe/accept.mjs <evidence.json> [more-evidence.json ...]

Strict acceptance gate for the excludeMatches site-pause matrix.
Fails (exit 1) if ANY scenario failed OR if ANY required scenario was skipped/UNTESTED
(including HTTPS default port 443, HTTPS non-default port, HTTPS dual-pause/single-resume,
HTTP default/non-default ports, restart persistence, and mid-way failure reconciliation).`);
}

async function main() {
  const files = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  if (files.length === 0 || process.argv.includes('--help') || process.argv.includes('-h')) {
    usage();
    process.exit(files.length === 0 ? 1 : 0);
  }

  const allRuns = [];
  for (const file of files) {
    const abs = resolve(file);
    const report = JSON.parse(await readFile(abs, 'utf8'));
    if (report.mode !== 'excludeMatches-candidate') {
      console.error(`[ACCEPT FAIL] ${file}: expected mode "excludeMatches-candidate", got "${report.mode}"`);
      process.exit(1);
    }
    for (const run of report.browserRuns || []) {
      allRuns.push({file, run});
    }
  }

  if (allRuns.length === 0) {
    console.error('[ACCEPT FAIL] No browser runs found in evidence files.');
    process.exit(1);
  }

  let totalPassed = 0;
  let totalFailed = 0;
  let totalUntested = 0;
  let fullCoverageRun = null;

  console.log('=== Site-Pause Origin Matrix Acceptance Check ===');
  for (const {file, run} of allRuns) {
    const version = run.browserVersion?.product || 'unavailable';
    const byId = new Map((run.results || []).map((r) => [r.id, r]));
    const missingOrUntested = [];
    const failed = [];

    for (const reqId of REQUIRED_SCENARIOS) {
      const entry = byId.get(reqId);
      if (!entry) {
        missingOrUntested.push(`${reqId} (MISSING)`);
      } else if (entry.status === 'UNTESTED') {
        missingOrUntested.push(`${reqId} (UNTESTED: ${entry.reason || 'no reason'})`);
      } else if (entry.status === 'FAIL') {
        failed.push(reqId);
      }
    }

    totalPassed += run.passedCount || 0;
    totalFailed += run.failedCount || 0;
    totalUntested += run.untestedCount || 0;

    console.log(
      `\nBrowser : ${run.browserName} (${version}) [${file}]`,
    );
    console.log(
      `Counts  : ${run.passedCount || 0} PASS, ${run.failedCount || 0} FAIL, ${run.untestedCount || 0} UNTESTED`,
    );
    if (failed.length > 0) {
      console.log(`Failed  : ${failed.join(', ')}`);
    }
    if (missingOrUntested.length > 0) {
      console.log('Skipped / Missing mandatory scenarios:');
      for (const item of missingOrUntested) {
        console.log(`  - ${item}`);
      }
    }

    if (failed.length === 0 && missingOrUntested.length === 0 && (run.failedCount || 0) === 0) {
      fullCoverageRun = {browserName: run.browserName, version, file};
    }
  }

  console.log('\n--- Acceptance Verdict ---');
  console.log(`Aggregate: ${totalPassed} PASS, ${totalFailed} FAIL, ${totalUntested} UNTESTED`);

  if (totalFailed > 0) {
    console.error('VERDICT: FAIL — one or more scenarios failed.');
    process.exit(1);
  }
  if (!fullCoverageRun) {
    console.error(
      `VERDICT: FAIL — no single browser run covered all ${REQUIRED_SCENARIOS.length} mandatory scenarios without skips.`,
    );
    process.exit(1);
  }

  console.log(
    `VERDICT: PASS — all ${REQUIRED_SCENARIOS.length}/${REQUIRED_SCENARIOS.length} mandatory scenarios passed with 0 failures (full coverage verified on ${fullCoverageRun.browserName} ${fullCoverageRun.version}).`,
  );
}

await main();
