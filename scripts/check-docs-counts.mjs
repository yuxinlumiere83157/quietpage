// Checks that the numbers quoted in README.md, README.zh-CN.md and CHANGELOG.md match the
// current build: rule and domain counts from dist/anti_ad.json and target/compile-report.json,
// the pinned list versions from lists.lock.json and the version in package.json. A pull request
// that refreshes the block lists has to update all three files in the same change.
//
// Usage: node scripts/check-docs-counts.mjs   (after `pnpm run build`)
// Exit codes: 0 all numbers match, 1 mismatch or missing build output.
import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLock } from './lists-lock.mjs';

const fmt = n => n.toLocaleString('en-US');

/** Derives the README figures from the built ruleset and the compile report. */
export function countsFromBuild(rules, report) {
  const allowRules = rules.filter(rule => rule.action.type === 'allow').length;
  const blockRules = rules.filter(rule => rule.action.type === 'block');
  const pathRules = blockRules.filter(rule => rule.condition.urlFilter !== undefined).length;
  const hostRuleDomains = blockRules
    .filter(rule => rule.condition.urlFilter === undefined)
    .reduce((sum, rule) => sum + (rule.condition.requestDomains?.length ?? 0), 0);
  const typedRules = report.output.typed.rules;
  const typedHosts = report.output.typed.kept;
  if (report.output.rules !== rules.length || report.output.path.rules !== pathRules) {
    throw new Error('compile report does not match anti_ad.json; rebuild with `pnpm run build`');
  }
  return {
    total: rules.length,
    wholeDomainRules: blockRules.length - pathRules - typedRules,
    wholeDomainHosts: hostRuleDomains - typedHosts,
    typedRules,
    typedHosts,
    pathRules,
    allowRules,
  };
}

/** Returns the phrases each document must contain for the given counts and pins. */
export function expectedPhrases(counts, pins) {
  const c = Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, fmt(value)]));
  const pinPhrases = pins.phrases;
  return {
    'README.md': [
      `${c.total} static rules`,
      `${c.wholeDomainRules} whole-domain rules covering ${c.wholeDomainHosts} domains`,
      `${c.typedRules} rules restricted to resource types, for ${c.typedHosts} EasyList hosts`,
      `${c.pathRules} EasyList host-and-path rules`,
      `${c.allowRules} narrowly scoped allow rules`,
      `(version ${pins.version})`,
      ...pinPhrases,
    ],
    'README.zh-CN.md': [
      `共 ${c.total} 条静态规则`,
      `${c.wholeDomainRules} 条整域名规则，覆盖 ${c.wholeDomainHosts} 个域名`,
      `${c.typedRules} 条限定资源类型的规则，涉及 ${c.typedHosts} 个 EasyList 主机`,
      `${c.pathRules} 条 EasyList 主机加路径规则`,
      `${c.allowRules} 条范围很窄的放行规则`,
      `（${pins.version}）`,
      ...pinPhrases,
    ],
  };
}

/**
 * Compares the documents with the counts. The newest rule count in CHANGELOG.md (its first
 * "N rules") must equal the current total, so a list refresh needs a changelog entry.
 */
export function checkDocs(docs, counts, pins) {
  const problems = [];
  for (const [file, phrases] of Object.entries(expectedPhrases(counts, pins))) {
    for (const phrase of phrases) {
      if (!docs[file].includes(phrase)) problems.push(`${file}: expected "${phrase}"`);
    }
  }
  const latest = docs['CHANGELOG.md'].match(/\b(\d[\d,]*) rules\b/);
  if (!latest) {
    problems.push('CHANGELOG.md: no rule count found');
  } else if (latest[1] !== fmt(counts.total)) {
    problems.push(`CHANGELOG.md: newest rule count is ${latest[1]}, build has ${fmt(counts.total)}`);
  }
  return problems;
}

/**
 * Values both READMEs must quote: the package version, the pinned commit of every list in
 * lists.lock.json and, for lists taken from a single file, that file's SHA-256.
 */
export function pinsFromLock(lock, version) {
  const phrases = [];
  for (const list of lock.lists) {
    phrases.push(list.commit);
    if (list.files.length === 1) phrases.push(list.files[0].sha256);
  }
  return { version, phrases };
}

async function main() {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const read = file => readFile(resolve(repoRoot, file), 'utf8');
  let rules;
  let report;
  try {
    rules = JSON.parse(await read('dist/anti_ad.json'));
    report = JSON.parse(await read('target/compile-report.json'));
  } catch (error) {
    console.error(`check-docs-counts: build output missing, run \`pnpm run build\` first (${error.message})`);
    return 1;
  }
  let counts;
  try {
    counts = countsFromBuild(rules, report);
  } catch (error) {
    console.error(`check-docs-counts: ${error.message}`);
    return 1;
  }
  const docs = Object.fromEntries(await Promise.all(
    ['README.md', 'README.zh-CN.md', 'CHANGELOG.md'].map(async file => [file, await read(file)]),
  ));
  const version = JSON.parse(await read('package.json')).version;
  const problems = checkDocs(docs, counts, pinsFromLock(readLock(), version));
  if (problems.length > 0) {
    console.error('check-docs-counts: documents do not match the build:');
    for (const problem of problems) console.error(`  ${problem}`);
    return 1;
  }
  console.log(`check-docs-counts: PASS (${fmt(counts.total)} rules, ` +
    `${fmt(counts.wholeDomainHosts)} whole-domain hosts)`);
  return 0;
}

async function isEntrypoint(url) {
  if (!process.argv[1]) return false;
  return (await realpath(process.argv[1])) === (await realpath(fileURLToPath(url)));
}

if (await isEntrypoint(import.meta.url)) process.exitCode = await main();
