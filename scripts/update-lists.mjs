// Moves the pins in lists.lock.json to the latest upstream commits and prepares a release.
//
// For every list it resolves the upstream HEAD commit, downloads the pinned files at that
// commit and compares their SHA-256 with the lock. If any list changed, it:
// - builds the current pins and the new pins and compares the compile reports;
// - writes the new pins to lists.lock.json and restores the new lists;
// - updates the counts, pins and version in README.md and README.zh-CN.md;
// - bumps the patch version in package.json and adds a dated CHANGELOG.md section.
// The comparison is printed and, with --summary-file, written as Markdown.
//
// Usage: node scripts/update-lists.mjs [--summary-file <path>] [--date YYYY-MM-DD]
// The changelog date defaults to today in Pacific/Auckland.
// When GITHUB_OUTPUT is set, writes `changed` (true/false), `version` and `total` (rules in
// all lists) to it.
// Exit codes: 0 updated or already current, 1 error.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, readFile, realpath, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { countsForLock, expectedPhrases, pinsFromLock, totalRules } from './check-docs-counts.mjs';
import { formatLock, rawFileUrl, readLock } from './lists-lock.mjs';
import { downloadBytes } from './restore-domains.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_URL = 'https://github.com/yuxinlumiere83157/quietpage';
const fmt = n => n.toLocaleString('en-US');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const short = commit => commit.slice(0, 7);

/**
 * Latest commit of a GitHub repository, via `git ls-remote`: of `branch` when given, else of
 * the default branch.
 */
export function latestCommit(repository, branch, run = execFileSync) {
  const ref = branch === undefined ? 'HEAD' : `refs/heads/${branch}`;
  const out = run('git', ['ls-remote', `https://github.com/${repository}.git`, ref], { encoding: 'utf8' });
  const commit = out.split(/\s+/)[0];
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`cannot resolve ${ref} of ${repository}`);
  return commit;
}

/**
 * Returns the new lock and the ids of the lists whose files changed. A list whose files are
 * byte-identical at the newer commit keeps its old commit, so unrelated upstream commits
 * do not produce a refresh.
 * Lists from the same repository and branch (EasyList and EasyPrivacy) always share one
 * commit: when one of them changes, the others move to that commit too, so the READMEs can
 * name a single commit per repository.
 */
export async function planUpdate(lock, { resolveCommit, fetchBytes }) {
  const next = structuredClone(lock);
  const changed = [];
  const sources = new Map();
  for (const list of next.lists) {
    const key = `${list.repository}#${list.branch ?? ''}`;
    if (!sources.has(key)) sources.set(key, { repository: list.repository, branch: list.branch, lists: [] });
    sources.get(key).lists.push(list);
  }
  for (const { repository, branch, lists } of sources.values()) {
    const commit = await resolveCommit(repository, branch);
    const moved = [];
    for (const list of lists) {
      if (commit === list.commit) continue;
      const candidate = { ...list, commit };
      const files = [];
      for (const file of list.files) {
        files.push({ path: file.path, sha256: sha256(await fetchBytes(rawFileUrl(candidate, file.path))) });
      }
      moved.push({ list, files, changed: files.some((file, i) => file.sha256 !== list.files[i].sha256) });
    }
    if (!moved.some(entry => entry.changed)) continue;
    for (const entry of moved) {
      entry.list.commit = commit;
      entry.list.files = entry.files;
    }
  }
  for (const list of next.lists) {
    const before = lock.lists.find(old => old.id === list.id);
    if (list.files.some((file, i) => file.sha256 !== before.files[i].sha256)) changed.push(list.id);
  }
  return { lock: next, changed };
}

/** Time zone of the changelog dates, so a release is dated the same wherever it is prepared. */
export const CHANGELOG_TIME_ZONE = 'Pacific/Auckland';

/** The date of `now` in CHANGELOG_TIME_ZONE, as YYYY-MM-DD. */
export function changelogDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: CHANGELOG_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const part = type => parts.find(p => p.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function bumpPatch(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`cannot bump "${version}": expected X.Y.Z`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

/** Replaces every old phrase with its new counterpart; each old phrase must be present. */
export function replacePhrases(text, oldPhrases, newPhrases, file) {
  let out = text;
  oldPhrases.forEach((phrase, i) => {
    if (phrase === newPhrases[i]) return;
    if (!out.includes(phrase)) throw new Error(`${file}: expected "${phrase}" before the update`);
    out = out.replaceAll(phrase, newPhrases[i]);
  });
  return out;
}

/**
 * Moves the [Unreleased] entries into a new dated section, adds the refresh entry under
 * "### Changed" and updates the comparison links at the bottom.
 */
export function updateChangelog(text, { version, previous, date, entry, repoUrl = REPO_URL }) {
  const heading = '## [Unreleased]';
  const start = text.indexOf(heading);
  if (start === -1) throw new Error('CHANGELOG.md has no [Unreleased] section');
  const bodyStart = start + heading.length;
  const nextSection = text.slice(bodyStart).search(/^## \[/m);
  if (nextSection === -1) throw new Error('CHANGELOG.md has no released section after [Unreleased]');
  const bodyEnd = bodyStart + nextSection;
  let body = text.slice(bodyStart, bodyEnd).trim();
  if (/^### Changed$/m.test(body)) {
    body = body.replace(/^### Changed\n\n/m, `### Changed\n\n- ${entry}\n`);
  } else {
    body = `### Changed\n\n- ${entry}${body ? `\n\n${body}` : ''}`;
  }
  let out = `${text.slice(0, bodyStart)}\n\n## [${version}] - ${date}\n\n${body}\n\n${text.slice(bodyEnd)}`;
  const unreleasedLink = /^\[Unreleased\]: .*$/m;
  if (!unreleasedLink.test(out)) throw new Error('CHANGELOG.md has no [Unreleased] link');
  out = out.replace(
    unreleasedLink,
    `[Unreleased]: ${repoUrl}/compare/v${version}...HEAD\n[${version}]: ${repoUrl}/compare/v${previous}...v${version}`,
  );
  return out;
}

export function changelogEntry(lock, changed, total) {
  const parts = lock.lists
    .filter(list => changed.includes(list.id))
    .map(list => `${list.name} to \`${short(list.commit)}\``);
  return `Updated the block lists: ${parts.join(', ')} (${fmt(total)} rules).`;
}

/**
 * For each configured scoped exception: whether a list still has its allow rule (the compiler
 * drops exceptions whose request domain that list does not block) and which block rule of
 * that list covers the request domain. `lists` are `{name, rules}`.
 */
export function scopedExceptionStatus(lists, exceptions) {
  const covers = (domains, host) => domains.some(d => host === d || host.endsWith(`.${d}`));
  return exceptions.map(exception => {
    for (const list of lists) {
      if (!list.rules) continue;
      const allow = list.rules.find(rule =>
        rule.action.type === 'allow' &&
        rule.condition.initiatorDomains?.includes(exception.initiatorDomain) &&
        rule.condition.requestDomains?.includes(exception.requestDomain));
      if (!allow) continue;
      const block = list.rules.find(rule =>
        rule.action.type === 'block' &&
        rule.condition.urlFilter === undefined &&
        covers(rule.condition.requestDomains ?? [], exception.requestDomain));
      return { ...exception, list: list.name, allowRuleId: allow.id, blockRuleId: block?.id ?? null };
    }
    return { ...exception, list: null, allowRuleId: null, blockRuleId: null };
  });
}

function change(before, after) {
  if (before === after) return fmt(after);
  const delta = after - before;
  return `${fmt(before)} → ${fmt(after)} (${delta > 0 ? '+' : ''}${fmt(delta)})`;
}

/** Markdown comparison of two builds; `before`/`after` are `{lists: [{id, name, counts, report}]}`. */
export function formatSummary({ oldLock, newLock, changed, before, after, exceptions, oldVersion, newVersion }) {
  const lines = ['### Lists', '', '| List | Before | After | Changed |', '|---|---|---|---|'];
  for (const list of newLock.lists) {
    const old = oldLock.lists.find(entry => entry.id === list.id);
    lines.push(`| ${list.name} (${list.repository}) | \`${short(old.commit)}\` | \`${short(list.commit)}\` | ${changed.includes(list.id) ? 'yes' : 'no'} |`);
  }
  lines.push('', '### Rulesets', '',
    '| List | Rules | Whole-domain hosts | Resource-type rules | Host-and-path rules | Allow rules |',
    '|---|---|---|---|---|---|');
  for (const list of after.lists) {
    if (!list.counts) continue;
    const a = list.counts;
    const b = before.lists.find(entry => entry.id === list.id).counts;
    lines.push(`| ${list.name} | ${['total', 'wholeDomainHosts', 'typedRules', 'pathRules', 'allowRules'].map(key => change(b[key], a[key])).join(' | ')} |`);
  }
  lines.push(`| All lists | ${change(totalRules(before.lists), totalRules(after.lists))} | | | | |`);
  const withCosmetic = after.lists.filter(list => list.cosmetic || before.lists.find(entry => entry.id === list.id)?.cosmetic);
  if (withCosmetic.length > 0) {
    lines.push('', '### Element hiding', '', '| List | Generic selectors | Site selectors | Sites |', '|---|---|---|---|');
    const none = { genericSelectors: 0, siteSelectors: 0, sites: 0 };
    for (const list of withCosmetic) {
      const a = list.cosmetic ?? none;
      const b = before.lists.find(entry => entry.id === list.id)?.cosmetic ?? none;
      lines.push(`| ${list.name} | ${['genericSelectors', 'siteSelectors', 'sites'].map(key => change(b[key], a[key])).join(' | ')} |`);
    }
  }
  const withStrict = after.lists.filter(list => list.strict || before.lists.find(entry => entry.id === list.id)?.strict);
  if (withStrict.length > 0) {
    lines.push('', '### Strict blocking', '', '| List | Hosts |', '|---|---|');
    for (const list of withStrict) {
      const b = before.lists.find(entry => entry.id === list.id)?.strict?.hosts ?? 0;
      lines.push(`| ${list.name} | ${change(b, list.strict?.hosts ?? 0)} |`);
    }
  }
  lines.push('', '### Sources', '', '| Source | Kept before | Kept after | Skipped before | Skipped after |', '|---|---|---|---|---|');
  // The report of a list used for strict blocking only has its sources under `strict`.
  const sourcesOf = list => list.report.sources ??
    list.report.strict.sources.map(s => ({ name: s.name, kept: s.acceptedLines, skippedTotal: s.skippedTotal }));
  const beforeSources = before.lists.flatMap(sourcesOf);
  for (const source of after.lists.flatMap(sourcesOf)) {
    const old = beforeSources.find(s => s.name === source.name) ?? { kept: 0, skippedTotal: 0 };
    lines.push(`| ${source.name} | ${fmt(old.kept)} | ${fmt(source.kept)} | ${fmt(old.skippedTotal)} | ${fmt(source.skippedTotal)} |`);
  }
  lines.push('', '### Scoped image allow rules', '');
  for (const e of exceptions) {
    const state = e.allowRuleId !== null
      ? `still needed: ${e.list} blocks it with rule ${e.blockRuleId} and allows it with rule ${e.allowRuleId}`
      : 'no list blocks it any more, so the allow rule was dropped; consider removing the entry from `scoped-exceptions.json`';
    lines.push(`- \`${e.requestDomain}\` on \`${e.initiatorDomain}\`: ${state}.`);
  }
  lines.push('', `Version: ${oldVersion} → ${newVersion}.`, '');
  return lines.join('\n');
}

function run(command, args) {
  execFileSync(command, args, { cwd: REPO_ROOT, stdio: ['ignore', 'inherit', 'inherit'] });
}

const BUILD_ARGS = ['build.mjs', '--mode', 'prod', '--lists', 'lists.lock.json'];

/** Restores the lists pinned in lists.lock.json and runs the production build. */
async function restoreAndBuild() {
  run(process.execPath, ['scripts/restore-domains.mjs']);
  run(process.execPath, BUILD_ARGS);
  run(process.execPath, ['scripts/check-budget.mjs', 'dist']);
  return { lists: await countsForLock(readLock(resolve(REPO_ROOT, 'lists.lock.json')), REPO_ROOT) };
}

async function main() {
  const { values } = parseArgs({
    options: {
      'summary-file': { type: 'string' },
      date: { type: 'string' },
    },
  });
  const date = values.date ?? changelogDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`invalid --date ${date}`);
  const output = async text => {
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, text);
  };

  const lockPath = resolve(REPO_ROOT, 'lists.lock.json');
  const oldLock = readLock(lockPath);
  const { lock: newLock, changed } = await planUpdate(oldLock, {
    resolveCommit: (repository, branch) => latestCommit(repository, branch),
    fetchBytes: downloadBytes,
  });
  if (changed.length === 0) {
    console.log('update-lists: all lists are current');
    await output('changed=false\n');
    return;
  }
  console.log(`update-lists: changed ${changed.join(', ')}`);

  const read = file => readFile(resolve(REPO_ROOT, file), 'utf8');
  const pkgText = await read('package.json');
  const oldVersion = JSON.parse(pkgText).version;
  const newVersion = bumpPatch(oldVersion);

  const before = await restoreAndBuild();
  await writeFile(lockPath, formatLock(newLock));
  let after;
  try {
    after = await restoreAndBuild();
  } catch (error) {
    await writeFile(lockPath, formatLock(oldLock));
    throw error;
  }

  const oldPhrases = expectedPhrases(before.lists, pinsFromLock(oldLock, oldVersion));
  const newPhrases = expectedPhrases(after.lists, pinsFromLock(newLock, newVersion));
  for (const file of ['README.md', 'README.zh-CN.md']) {
    await writeFile(resolve(REPO_ROOT, file), replacePhrases(await read(file), oldPhrases[file], newPhrases[file], file));
  }
  await writeFile(resolve(REPO_ROOT, 'package.json'), pkgText.replace(`"version": "${oldVersion}"`, `"version": "${newVersion}"`));
  await writeFile(resolve(REPO_ROOT, 'CHANGELOG.md'), updateChangelog(await read('CHANGELOG.md'), {
    version: newVersion,
    previous: oldVersion,
    date,
    entry: changelogEntry(newLock, changed, totalRules(after.lists)),
  }));

  // Rebuild so that dist/manifest.json carries the new version.
  run(process.execPath, BUILD_ARGS);

  const exceptions = JSON.parse(await read('crates/domain-compiler/scoped-exceptions.json'));
  const summary = formatSummary({
    oldLock,
    newLock,
    changed,
    before,
    after,
    exceptions: scopedExceptionStatus(after.lists, exceptions),
    oldVersion,
    newVersion,
  });
  console.log(summary);
  if (values['summary-file']) await writeFile(values['summary-file'], summary);
  await output(`changed=true\nversion=${newVersion}\ntotal=${fmt(totalRules(after.lists))}\n`);
}

async function isEntrypoint(url) {
  if (!process.argv[1]) return false;
  return (await realpath(process.argv[1])) === (await realpath(fileURLToPath(url)));
}

if (await isEntrypoint(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(`update-lists: ${error.message}`);
    process.exitCode = 1;
  }
}
