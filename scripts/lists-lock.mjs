// Reads, validates and writes lists.lock.json, which pins every upstream block list to a
// commit and the SHA-256 of each file taken from it. scripts/restore-domains.mjs downloads
// exactly these files; scripts/update-lists.mjs moves the pins to newer upstream commits.
//
// Optional keys:
// - `branch`: the upstream branch to follow instead of the default branch.
// - `strict`: the list is a host list used for strict blocking only (see
//   crates/domain-compiler/src/strict.rs); it has no network ruleset.
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const LOCK_PATH = fileURLToPath(new URL('../lists.lock.json', import.meta.url));

const COMMIT_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[a-z][a-z0-9-]*$/;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const PATH_RE = /^[\w.-]+(\/[\w.-]+)*$/;
const OUTPUT_RE = /^[\w.-]+\.txt$/;
const BRANCH_RE = /^[\w.-]+(\/[\w.-]+)*$/;
const LIST_KEYS = ['id', 'name', 'repository', 'license', 'source', 'defaultEnabled', 'branch', 'commit', 'strict', 'output', 'files'];

function fail(message) {
  throw new Error(`lists.lock.json: ${message}`);
}

/** Checks the structure of a parsed lock and returns it unchanged. */
export function validateLock(lock) {
  if (!lock || typeof lock !== 'object' || !Array.isArray(lock.lists) || lock.lists.length === 0) {
    fail('expected an object with a non-empty "lists" array');
  }
  if (Object.keys(lock).some(key => key !== 'lists')) fail('unknown top-level key');
  const ids = new Set();
  const outputs = new Set();
  for (const list of lock.lists) {
    const label = list?.id ?? '(no id)';
    for (const key of Object.keys(list ?? {})) {
      if (!LIST_KEYS.includes(key)) fail(`${label}: unknown key "${key}"`);
    }
    if (typeof list.id !== 'string' || !ID_RE.test(list.id)) fail(`${label}: invalid id`);
    if (ids.has(list.id)) fail(`${label}: duplicate id`);
    ids.add(list.id);
    for (const key of ['name', 'license']) {
      if (typeof list[key] !== 'string' || list[key].trim() === '') fail(`${label}: missing ${key}`);
    }
    if (list.source !== undefined && !/^https:\/\/\S+$/.test(list.source)) fail(`${label}: invalid source`);
    if (typeof list.defaultEnabled !== 'boolean') fail(`${label}: defaultEnabled must be true or false`);
    if (typeof list.repository !== 'string' || !REPO_RE.test(list.repository)) fail(`${label}: invalid repository`);
    if (list.branch !== undefined && (typeof list.branch !== 'string' || !BRANCH_RE.test(list.branch))) fail(`${label}: invalid branch`);
    if (typeof list.commit !== 'string' || !COMMIT_RE.test(list.commit)) fail(`${label}: invalid commit`);
    if (list.strict !== undefined && list.strict !== true) fail(`${label}: strict must be true when present`);
    if (typeof list.output !== 'string' || !OUTPUT_RE.test(list.output)) fail(`${label}: invalid output`);
    if (outputs.has(list.output)) fail(`${label}: duplicate output ${list.output}`);
    outputs.add(list.output);
    if (!Array.isArray(list.files) || list.files.length === 0) fail(`${label}: no files`);
    const paths = new Set();
    for (const file of list.files) {
      if (Object.keys(file ?? {}).sort().join() !== 'path,sha256') fail(`${label}: file entries need path and sha256`);
      if (!PATH_RE.test(file.path) || file.path.split('/').some(part => /^\.+$/.test(part)) || paths.has(file.path)) fail(`${label}: invalid or duplicate path ${file.path}`);
      paths.add(file.path);
      if (!SHA256_RE.test(file.sha256)) fail(`${label}: invalid sha256 for ${file.path}`);
    }
    if (list.files.length > 1 && list.source === undefined) {
      fail(`${label}: a list assembled from several files needs a source URL for its header`);
    }
  }
  return lock;
}

export function parseLock(text) {
  return validateLock(JSON.parse(text));
}

export function readLock(path = LOCK_PATH) {
  return parseLock(readFileSync(path, 'utf8'));
}

/** Serialises a lock with one line per file, so that a refresh shows one changed line per file. */
export function formatLock(lock) {
  validateLock(lock);
  const lists = lock.lists.map(list => {
    const lines = [];
    for (const key of LIST_KEYS) {
      if (key === 'files' || list[key] === undefined) continue;
      lines.push(`      ${JSON.stringify(key)}: ${JSON.stringify(list[key])},`);
    }
    const files = list.files
      .map(file => `        { "path": ${JSON.stringify(file.path)}, "sha256": ${JSON.stringify(file.sha256)} }`)
      .join(',\n');
    lines.push(`      "files": [\n${files}\n      ]`);
    return `    {\n${lines.join('\n')}\n    }`;
  });
  return `{\n  "lists": [\n${lists.join(',\n')}\n  ]\n}\n`;
}

export async function writeLock(lock, path = LOCK_PATH) {
  await writeFile(path, formatLock(lock));
}

export function findList(lock, id) {
  const list = lock.lists.find(entry => entry.id === id);
  if (!list) fail(`no list with id "${id}"`);
  return list;
}

/** Static ruleset id (and dist file name without `.json`) of a list: `easylist-china` -> `easylist_china`. */
export function rulesetId(list) {
  return list.id.replaceAll('-', '_');
}

/** Raw download URL of one pinned file. */
export function rawFileUrl(list, path, base = 'https://raw.githubusercontent.com') {
  return `${base}/${list.repository}/${list.commit}/${path}`;
}
