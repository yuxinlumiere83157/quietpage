// Checks that the numbers quoted in README.md, README.zh-CN.md and CHANGELOG.md match the
// current build: per-list rule and domain counts from dist/<ruleset>.json and
// target/compile-reports/<ruleset>.json, element hiding counts from dist/cosmetic/<ruleset>.json,
// strict blocking counts from dist/strict/<ruleset>.json, the pinned list versions from
// lists.lock.json and the
// version in package.json. A pull request that refreshes the block lists has to update all
// three files in the same change.
//
// Usage: node scripts/check-docs-counts.mjs   (after `pnpm run build`)
// Exit codes: 0 all numbers match, 1 mismatch or missing build output.
import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLock, rulesetId } from './lists-lock.mjs';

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
    throw new Error('compile report does not match the built ruleset; rebuild with `pnpm run build`');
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

/**
 * Element hiding figures of one list from its data file (dist/cosmetic/<ruleset>.json), checked
 * against the compile report. `null` for a list without element hiding rules.
 */
export function cosmeticCountsFromBuild(data, report) {
  const output = report.cosmetic?.output;
  if (!data) {
    if (output && output.genericSelectors + output.siteSelectors > 0) {
      throw new Error('element hiding data missing for a list with element hiding rules; rebuild with `pnpm run build`');
    }
    return null;
  }
  const sizes = map => Object.values(map).reduce((sum, list) => sum + list.length, 0);
  const counts = {
    genericSelectors: sizes(data.generic.ids) + sizes(data.generic.classes) + data.generic.other.length,
    siteSelectors: Object.values(data.sites).reduce((sum, rules) => sum + (rules.hide?.length ?? 0), 0),
    sites: Object.keys(data.sites).length,
  };
  if (!output || Object.entries(counts).some(([key, value]) => output[key] !== value)) {
    throw new Error('compile report does not match the element hiding data; rebuild with `pnpm run build`');
  }
  return counts;
}

/**
 * Strict blocking figures of one list from its data file (dist/strict/<ruleset>.json), checked
 * against the compile report. `null` for a list without strict blocking hosts.
 */
export function strictCountsFromBuild(data, report) {
  const output = report.strict?.output;
  if (!data) {
    if (output && output.hosts > 0) {
      throw new Error('strict blocking data missing for a list with strict blocking hosts; rebuild with `pnpm run build`');
    }
    return null;
  }
  if (!output || output.hosts !== data.hosts.length || output.excluded !== data.excluded.length) {
    throw new Error('compile report does not match the strict blocking data; rebuild with `pnpm run build`');
  }
  return { hosts: data.hosts.length };
}

/** The lists with a network ruleset (lists used for strict blocking only have none). */
export function networkLists(lists) {
  return lists.filter(list => list.counts !== null);
}

/** Sum of the rule counts of all lists. */
export function totalRules(lists) {
  return networkLists(lists).reduce((sum, list) => sum + list.counts.total, 0);
}

/**
 * Returns the phrases each document must contain. `lists` are `{name, defaultEnabled, counts,
 * cosmetic, strict}` in lock order; each list with a network ruleset becomes one row of the
 * block list table in both READMEs, and each list with strict blocking hosts one row of the
 * strict blocking table.
 */
export function expectedPhrases(allLists, pins) {
  const lists = networkLists(allLists);
  const all = fmt(totalRules(lists));
  const onByDefault = fmt(totalRules(lists.filter(list => list.defaultEnabled)));
  // With every list on by default the table rows say so; there is no separate subtotal.
  const someOff = lists.some(list => !list.defaultEnabled);
  const row = (list, on, off) => {
    const c = list.counts;
    return `| ${list.name} | ${list.defaultEnabled ? on : off} | ${[c.total, c.wholeDomainHosts, c.typedRules, c.pathRules, c.allowRules].map(fmt).join(' | ')} |`;
  };
  // Element hiding table: lists with element hiding rules only.
  const cosmeticRows = lists.filter(list => list.cosmetic).map(list => {
    const c = list.cosmetic;
    return `| ${list.name} | ${[c.genericSelectors, c.siteSelectors, c.sites].map(fmt).join(' | ')} |`;
  });
  const strictRow = (list, on, off) => `| ${list.name} | ${list.defaultEnabled ? on : off} | ${fmt(list.strict.hosts)} |`;
  const withStrict = allLists.filter(list => list.strict);
  return {
    'README.md': [
      `${all} static rules in ${lists.length} lists`,
      ...(someOff ? [`${onByDefault} of them in the lists that are on by default`] : []),
      ...lists.map(list => row(list, 'on', 'off')),
      ...cosmeticRows,
      ...withStrict.map(list => strictRow(list, 'on', 'off')),
      `(version ${pins.version})`,
      ...pins.phrases,
    ],
    'README.zh-CN.md': [
      `${lists.length} 个列表共 ${all} 条静态规则`,
      ...(someOff ? [`默认开启的列表共 ${onByDefault} 条`] : []),
      ...lists.map(list => row(list, '开启', '关闭')),
      ...cosmeticRows,
      ...withStrict.map(list => strictRow(list, '开启', '关闭')),
      `（${pins.version}）`,
      ...pins.phrases,
    ],
  };
}

/**
 * Compares the documents with the counts. The newest rule count in CHANGELOG.md (its first
 * "N rules") must equal the current total, so a list refresh needs a changelog entry.
 */
export function checkDocs(docs, lists, pins) {
  const problems = [];
  const total = totalRules(lists);
  for (const [file, phrases] of Object.entries(expectedPhrases(lists, pins))) {
    for (const phrase of phrases) {
      if (!docs[file].includes(phrase)) problems.push(`${file}: expected "${phrase}"`);
    }
  }
  const latest = docs['CHANGELOG.md'].match(/\b(\d[\d,]*) rules\b/);
  if (!latest) {
    problems.push('CHANGELOG.md: no rule count found');
  } else if (latest[1] !== fmt(total)) {
    problems.push(`CHANGELOG.md: newest rule count is ${latest[1]}, build has ${fmt(total)}`);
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
  // Lists from the same repository share a commit, which the READMEs name once.
  return { version, phrases: [...new Set(phrases)] };
}

/** Per-list counts of the build in `repoRoot`, in lock order. */
export async function countsForLock(lock, repoRoot) {
  const lists = [];
  const optional = async path => {
    try {
      return JSON.parse(await readFile(resolve(repoRoot, path), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  };
  for (const list of lock.lists) {
    const ruleset = rulesetId(list);
    let rules = null;
    let report;
    try {
      // Lists used for strict blocking only have a compile report but no ruleset.
      if (!list.strict) rules = JSON.parse(await readFile(resolve(repoRoot, 'dist', ruleset + '.json'), 'utf8'));
      report = JSON.parse(await readFile(resolve(repoRoot, 'target', 'compile-reports', ruleset + '.json'), 'utf8'));
    } catch (error) {
      throw new Error(`build output for ${list.name} missing, run \`pnpm run build\` first (${error.message})`);
    }
    const strict = strictCountsFromBuild(await optional(`dist/strict/${ruleset}.json`), report);
    if (list.strict && !strict) throw new Error(`strict blocking data for ${list.name} missing, run \`pnpm run build\` first`);
    lists.push({
      id: list.id, name: list.name, ruleset, defaultEnabled: list.defaultEnabled, rules, report,
      counts: rules ? countsFromBuild(rules, report) : null,
      cosmetic: rules ? cosmeticCountsFromBuild(await optional(`dist/cosmetic/${ruleset}.json`), report) : null,
      strict,
    });
  }
  return lists;
}

async function main() {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const read = file => readFile(resolve(repoRoot, file), 'utf8');
  const lock = readLock();
  let lists;
  try {
    lists = await countsForLock(lock, repoRoot);
  } catch (error) {
    console.error(`check-docs-counts: ${error.message}`);
    return 1;
  }
  const docs = Object.fromEntries(await Promise.all(
    ['README.md', 'README.zh-CN.md', 'CHANGELOG.md'].map(async file => [file, await read(file)]),
  ));
  const version = JSON.parse(await read('package.json')).version;
  const problems = checkDocs(docs, lists, pinsFromLock(lock, version));
  if (problems.length > 0) {
    console.error('check-docs-counts: documents do not match the build:');
    for (const problem of problems) console.error(`  ${problem}`);
    return 1;
  }
  console.log(`check-docs-counts: PASS (${fmt(totalRules(lists))} rules in ${networkLists(lists).length} lists)`);
  return 0;
}

async function isEntrypoint(url) {
  if (!process.argv[1]) return false;
  return (await realpath(process.argv[1])) === (await realpath(fileURLToPath(url)));
}

if (await isEntrypoint(import.meta.url)) process.exitCode = await main();
