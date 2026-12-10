import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/**
 * @typedef {{ origin?: string, path: string, arrayPath: string[], field: string, equals: string | boolean | number }} JsonCleanRule
 * @typedef {{ domains: string[], path?: string, resourceTypes: string[] }} DnrBlockRule
 * @typedef {{
 *   id: string,
 *   origin: string,
 *   hostname: string,
 *   jsonRules: JsonCleanRule[],
 *   blockRules: DnrBlockRule[],
 *   hideSelectors: string[]
 * }} NormalizedSiteRule
 */

const ID_RE = /^[a-z][a-z0-9_]*$/;
const ORIGIN_RE = /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/;
const HOST_RE = /^[a-z0-9.-]+$/;
const PATH_RE = /^\/[a-zA-Z0-9_./-]+$/;
const DOT_PATH_RE = /^[a-zA-Z_]\w*(\.[a-zA-Z_]\w*)*$/;
const FIELD_RE = /^[a-zA-Z_][\w-]*$/;
const CLASS_RE = /^[a-zA-Z][\w-]*$/;
const ALLOWED_RESOURCE_TYPES = new Set([
  'image',
  'script',
  'xmlhttprequest',
  'ping',
  'media',
  'sub_frame',
  'stylesheet',
  'font',
  'websocket',
  'other',
]);
const TOP_LEVEL_KEYS = new Set([
  'id',
  'origin',
  'jsonRules',
  'blockRules',
  'hideClasses',
  'hideSelectors',
  'shadowCardFilters',
  // Concise single-rule shorthand keys:
  'thirdParty',
  'blockPath',
  'jsonPath',
  'arrayKey',
  'arrayPath',
  'itemKey',
  'itemValue',
  'hideClass',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidHost(host) {
  if (typeof host !== 'string' || !HOST_RE.test(host)) return false;
  try {
    return new URL('https://' + host).hostname === host;
  } catch {
    return false;
  }
}

function isValidSelector(selector) {
  return (
    typeof selector === 'string' &&
    selector.trim().length > 0 &&
    selector === selector.trim() &&
    !/[{};@\r\n]/.test(selector) &&
    !selector.includes('/*') &&
    !selector.includes('*/')
  );
}

function isValidOrigin(rawOrigin) {
  if (typeof rawOrigin !== 'string' || !ORIGIN_RE.test(rawOrigin)) return null;
  try {
    const parsed = new URL(rawOrigin);
    return parsed.origin === rawOrigin ? parsed : null;
  } catch {
    return null;
  }
}

function isValidEqualsValue(value, allowEmptyString = true) {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') {
    return (allowEmptyString || value.length > 0) && value.length <= 128;
  }
  return false;
}

function parseArrayPath(arrayPath, arrayKey) {
  const validPath =
    Array.isArray(arrayPath) &&
    arrayPath.length > 0 &&
    arrayPath.every(
      (key) =>
        typeof key === 'string' &&
        key.length > 0 &&
        key.length <= 128 &&
        !/[\r\n]/.test(key),
    );
  const validKey = typeof arrayKey === 'string' && DOT_PATH_RE.test(arrayKey);
  if (arrayKey === undefined) {
    return validPath ? [...arrayPath] : null;
  }
  if (arrayPath === undefined && validKey) {
    return arrayKey.split('.');
  }
  return null;
}

/**
 * Validate and normalize a raw site rule JSON object into canonical form.
 * Supports both multi-rule arrays (`jsonRules`, `blockRules`, `hideSelectors`/`hideClasses`)
 * and the concise flat shorthand (`jsonPath`, `thirdParty` + `blockPath`, `hideClass`).
 *
 * @param {unknown} raw
 * @param {string} label
 * @returns {NormalizedSiteRule}
 */
export function normalizeSiteRule(raw, label = 'rule') {
  const fail = (prefix = 'Invalid rule fields: ') => {
    throw new Error(prefix + label);
  };
  if (!isPlainObject(raw)) fail();
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) fail();
  }

  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) fail();
  if (typeof raw.origin !== 'string' || !ORIGIN_RE.test(raw.origin)) fail();
  const parsedOrigin = isValidOrigin(raw.origin);
  if (!parsedOrigin) fail('Invalid or duplicate site: ');

  // 1. JSON cleaning rules (optional)
  const hasFlatJson =
    raw.jsonPath !== undefined ||
    raw.arrayPath !== undefined ||
    raw.arrayKey !== undefined ||
    raw.itemKey !== undefined ||
    raw.itemValue !== undefined;
  if (raw.jsonRules !== undefined && hasFlatJson) fail();

  /** @type {JsonCleanRule[]} */
  const jsonRules = [];
  if (raw.jsonRules !== undefined) {
    if (!Array.isArray(raw.jsonRules) || raw.jsonRules.length === 0) fail();
    const jsonEntryKeys = new Set(['origin', 'path', 'arrayPath', 'arrayKey', 'field', 'equals']);
    for (const entry of raw.jsonRules) {
      if (!isPlainObject(entry)) fail();
      for (const k of Object.keys(entry)) {
        if (!jsonEntryKeys.has(k)) fail();
      }
      if (entry.origin !== undefined && !isValidOrigin(entry.origin)) {
        fail();
      }
      const resolvedPath = parseArrayPath(entry.arrayPath, entry.arrayKey);
      if (
        !resolvedPath ||
        typeof entry.path !== 'string' ||
        !PATH_RE.test(entry.path) ||
        typeof entry.field !== 'string' ||
        !FIELD_RE.test(entry.field) ||
        !isValidEqualsValue(entry.equals, true)
      ) {
        fail();
      }
      jsonRules.push({
        ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
        path: entry.path,
        arrayPath: resolvedPath,
        field: entry.field,
        equals: entry.equals,
      });
    }
  } else if (hasFlatJson) {
    const resolvedPath = parseArrayPath(raw.arrayPath, raw.arrayKey);
    if (
      !resolvedPath ||
      typeof raw.jsonPath !== 'string' ||
      !PATH_RE.test(raw.jsonPath) ||
      typeof raw.itemKey !== 'string' ||
      !FIELD_RE.test(raw.itemKey) ||
      !isValidEqualsValue(raw.itemValue, false)
    ) {
      fail();
    }
    jsonRules.push({
      path: raw.jsonPath,
      arrayPath: resolvedPath,
      field: raw.itemKey,
      equals: raw.itemValue,
    });
  }

  // 2. Third-party DNR block rules (optional)
  const hasFlatBlock = raw.thirdParty !== undefined || raw.blockPath !== undefined;
  if (raw.blockRules !== undefined && hasFlatBlock) fail();

  /** @type {DnrBlockRule[]} */
  const blockRules = [];
  if (raw.blockRules !== undefined) {
    if (!Array.isArray(raw.blockRules) || raw.blockRules.length === 0) fail();
    const blockEntryKeys = new Set(['domains', 'path', 'resourceTypes']);
    for (const entry of raw.blockRules) {
      if (!isPlainObject(entry)) fail();
      for (const k of Object.keys(entry)) {
        if (!blockEntryKeys.has(k)) fail();
      }
      if (
        !Array.isArray(entry.domains) ||
        entry.domains.length === 0 ||
        !entry.domains.every(isValidHost)
      ) {
        fail();
      }
      if (entry.path !== undefined && (typeof entry.path !== 'string' || !PATH_RE.test(entry.path))) {
        fail();
      }
      const resourceTypes = entry.resourceTypes ?? ['image'];
      if (
        !Array.isArray(resourceTypes) ||
        resourceTypes.length === 0 ||
        !resourceTypes.every((t) => typeof t === 'string' && ALLOWED_RESOURCE_TYPES.has(t))
      ) {
        fail();
      }
      blockRules.push({
        domains: [...entry.domains],
        ...(entry.path !== undefined ? { path: entry.path } : {}),
        resourceTypes: [...resourceTypes],
      });
    }
  } else if (hasFlatBlock) {
    if (typeof raw.thirdParty !== 'string' || !HOST_RE.test(raw.thirdParty)) fail();
    if (!isValidHost(raw.thirdParty)) fail('Invalid or duplicate site: ');
    if (typeof raw.blockPath !== 'string' || !PATH_RE.test(raw.blockPath)) fail();
    blockRules.push({
      domains: [raw.thirdParty],
      path: raw.blockPath,
      resourceTypes: ['image'],
    });
  }

  // 3. CSS hiding rules (optional)
  const cssModeCount =
    Number(raw.hideClass !== undefined) +
    Number(raw.hideClasses !== undefined) +
    Number(raw.hideSelectors !== undefined);
  if (cssModeCount > 1) fail();

  /** @type {string[]} */
  const hideSelectors = [];
  if (raw.hideClass !== undefined) {
    if (typeof raw.hideClass !== 'string' || !CLASS_RE.test(raw.hideClass)) fail();
    hideSelectors.push('.' + raw.hideClass);
  } else if (raw.hideClasses !== undefined) {
    if (
      !Array.isArray(raw.hideClasses) ||
      raw.hideClasses.length === 0 ||
      !raw.hideClasses.every((c) => typeof c === 'string' && CLASS_RE.test(c))
    ) {
      fail();
    }
    for (const c of raw.hideClasses) hideSelectors.push('.' + c);
  } else if (raw.hideSelectors !== undefined) {
    if (
      !Array.isArray(raw.hideSelectors) ||
      raw.hideSelectors.length === 0 ||
      !raw.hideSelectors.every(isValidSelector)
    ) {
      fail();
    }
    hideSelectors.push(...raw.hideSelectors);
  }

  // 4. Scoped Shadow DOM card filters (optional)
  const shadowCardFilters = [];
  if (raw.shadowCardFilters !== undefined) {
    if (!Array.isArray(raw.shadowCardFilters) || raw.shadowCardFilters.length === 0) fail();
    const filterKeys = new Set([
      'containerPath',
      'cardSelector',
      'hostMatchSelector',
      'shadowMatchSelector',
    ]);
    for (const entry of raw.shadowCardFilters) {
      if (!isPlainObject(entry)) fail();
      for (const k of Object.keys(entry)) {
        if (!filterKeys.has(k)) fail();
      }
      if (
        !Array.isArray(entry.containerPath) ||
        entry.containerPath.length === 0 ||
        !entry.containerPath.every(isValidSelector) ||
        !isValidSelector(entry.cardSelector) ||
        !isValidSelector(entry.hostMatchSelector) ||
        !isValidSelector(entry.shadowMatchSelector)
      ) {
        fail();
      }
      shadowCardFilters.push({
        containerPath: [...entry.containerPath],
        cardSelector: entry.cardSelector,
        hostMatchSelector: entry.hostMatchSelector,
        shadowMatchSelector: entry.shadowMatchSelector,
      });
    }
  }

  if (
    jsonRules.length === 0 &&
    blockRules.length === 0 &&
    hideSelectors.length === 0 &&
    shadowCardFilters.length === 0
  ) {
    fail();
  }

  return {
    id: raw.id,
    origin: raw.origin,
    hostname: parsedOrigin.hostname,
    jsonRules,
    blockRules,
    hideSelectors,
    shadowCardFilters,
  };
}

function toEmbeddedSitePayload(site) {
  const shadowCardFilters = Array.isArray(site?.shadowCardFilters)
    ? site.shadowCardFilters.map((entry) => ({
        containerPath: [...entry.containerPath],
        cardSelector: entry.cardSelector,
        hostMatchSelector: entry.hostMatchSelector,
        shadowMatchSelector: entry.shadowMatchSelector,
      }))
    : [];
  if (Array.isArray(site?.jsonRules)) {
    return {
      jsonRules: site.jsonRules.map((entry) => ({
        ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
        path: entry.path,
        arrayPath: Array.isArray(entry.arrayPath) ? entry.arrayPath : entry.arrayKey.split('.'),
        field: entry.field,
        equals: entry.equals,
      })),
      ...(shadowCardFilters.length > 0 ? { shadowCardFilters } : {}),
    };
  }
  return {
    jsonRules: [
      {
        path: site.jsonPath,
        arrayPath: Array.isArray(site.arrayPath) ? site.arrayPath : site.arrayKey.split('.'),
        field: site.itemKey,
        equals: site.itemValue,
      },
    ],
    ...(shadowCardFilters.length > 0 ? { shadowCardFilters } : {}),
  };
}

export function normalizeSourceEol(text) {
  return text.replaceAll('\r\n', '\n');
}

async function readSourceText(filePath) {
  return normalizeSourceEol(await readFile(filePath, 'utf8'));
}

export function bundleReader(readerTemplate, cleanerSource, site, shadowFilterSource = '') {
  const normalizedTemplate = normalizeSourceEol(readerTemplate);
  const normalizedCleaner = normalizeSourceEol(cleanerSource);
  const normalizedShadow = normalizeSourceEol(shadowFilterSource);
  if (!normalizedTemplate.includes('/* CLEANER */')) {
    throw new Error('Reader template missing /* CLEANER */ placeholder');
  }
  if (!normalizedTemplate.includes('= SITE;')) {
    throw new Error('Reader template missing = SITE; placeholder');
  }
  const inlineCleaner = normalizedCleaner.replace(
    /^export\s+(?=function\s+cleanJson\b)/m,
    '',
  );
  if (inlineCleaner === normalizedCleaner) {
    throw new Error('Cleaner source missing export function cleanJson');
  }
  const payload = toEmbeddedSitePayload(site);
  let inlineShadow = '';
  if (Array.isArray(payload.shadowCardFilters) && payload.shadowCardFilters.length > 0) {
    if (!normalizedTemplate.includes('/* SHADOW_CARD_FILTER */')) {
      throw new Error('Reader template missing /* SHADOW_CARD_FILTER */ placeholder');
    }
    inlineShadow = normalizedShadow.replace(
      /^export\s+(?=function\s+installShadowCardFilters\b)/m,
      '',
    );
    if (!normalizedShadow || inlineShadow === normalizedShadow) {
      throw new Error('Shadow filter source missing export function installShadowCardFilters');
    }
  }
  return normalizedTemplate
    .replace('/* CLEANER */', () => inlineCleaner.trim())
    .replace('/* SHADOW_CARD_FILTER */', () => inlineShadow.trim())
    .replace('= SITE;', () => '= ' + JSON.stringify(payload) + ';');
}

export function bundlePauseSync(pauseSyncTemplate, sites) {
  const normalizedTemplate = normalizeSourceEol(pauseSyncTemplate);
  if (!normalizedTemplate.includes('/* SITES */ []')) {
    throw new Error('Pause sync template missing /* SITES */ [] placeholder');
  }
  return normalizedTemplate.replace('/* SITES */ []', () => JSON.stringify(sites));
}

export function bundleLists(listsTemplate, lists, trackingParams = null) {
  const normalizedTemplate = normalizeSourceEol(listsTemplate);
  if (!normalizedTemplate.includes('/* LISTS */ []')) {
    throw new Error('Lists template missing /* LISTS */ [] placeholder');
  }
  if (!normalizedTemplate.includes('/* TRACKING_PARAMS */ null')) {
    throw new Error('Lists template missing /* TRACKING_PARAMS */ null placeholder');
  }
  return normalizedTemplate
    .replace('/* LISTS */ []', () => JSON.stringify(lists))
    .replace('/* TRACKING_PARAMS */ null', () => JSON.stringify(trackingParams));
}

/** Static ruleset that removes tracking parameters from top-level navigations. */
export const TRACKING_PARAMS_RULESET = 'tracking_params';
/** The built-in tracking parameter list, compiled together with the $removeparam rules of the lists. */
const TRACKING_PARAMS_LIST = 'lists/tracking-parameters.txt';
const PARAM_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * The rules of the tracking parameter ruleset: two per parameter, for `?name` and `&name`
 * followed by `=`, `&` or the end of the address (`^`), so that only addresses that contain a
 * listed parameter are redirected. Each rule removes all listed parameters with
 * `queryTransform.removeParams`, so one redirect cleans the whole address. Indexed URL filters
 * are used rather than one regular expression, which would exceed Chrome's memory limit for
 * regular expressions with this many names. Parameter names are case-sensitive.
 */
export function trackingParamsRules(params) {
  if (params.length === 0 || !params.every((name) => PARAM_NAME_RE.test(name))) {
    throw new Error('Invalid tracking parameter names');
  }
  return params.flatMap((name, i) => ['?', '&'].map((separator, j) => ({
    id: 2 * i + j + 1,
    priority: 1,
    action: { type: 'redirect', redirect: { transform: { queryTransform: { removeParams: params } } } },
    condition: { urlFilter: `${separator}${name}^`, isUrlFilterCaseSensitive: true, resourceTypes: ['main_frame'] },
  })));
}

/** Runtime files shared by the background worker, the popup and the options page. */
/** Builds for Firefox (`--target firefox`). */
export const FIREFOX_ADDON_ID = '{5ddabe2b-69a5-42a0-93cd-0054a1ef3f50}';
// Registered content scripts in the page's main world need Firefox 128.
export const FIREFOX_MIN_VERSION = '128.0';

/**
 * The Firefox manifest for a Chrome manifest: Firefox runs the background modules as an event
 * page (background.scripts) instead of a service worker, and needs an add-on ID. The extension
 * collects no data, which add-ons signed by addons.mozilla.org must declare.
 */
export function firefoxManifest(manifest) {
  const { minimum_chrome_version, ...rest } = manifest;
  const result = { ...rest };
  if (result.background) result.background = { scripts: ['background.js'], type: 'module' };
  result.browser_specific_settings = {
    gecko: {
      id: FIREFOX_ADDON_ID,
      strict_min_version: FIREFOX_MIN_VERSION,
      data_collection_permissions: { required: ['none'] },
    },
  };
  return result;
}

const RUNTIME_MODULES = ['background.js', 'pause-sync.js', 'settings.js', 'custom-rules.js', 'selector.js', 'lists.js', 'cosmetic.js', 'strict.js'];
/** Element hiding content script, added when a list has element hiding rules. */
const COSMETIC_CONTENT_SCRIPT = 'cosmetic-content.js';
/** Element picker, injected from the popup; added with the element hiding script and the popup. */
const PICKER_SCRIPT = 'picker.js';
const COSMETIC_DIR = 'cosmetic';
/** Strict blocking hosts per list, and the warning page that blocked navigations open. */
const STRICT_DIR = 'strict';
const STRICT_FILES = ['blocked.html', 'blocked.js'];
const UI_FILES = ['popup.html', 'popup.js', 'options.html', 'options.js'];

async function readPackageVersion(root) {
  try {
    const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.length > 0) {
      return pkg.version;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  return '0.0.0';
}

async function pruneStaleBuildFiles(outDir, keepNames) {
  const entries = await readdir(outDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '_metadata') continue;
    if (!keepNames.has(entry.name)) {
      await rm(resolve(outDir, entry.name), { recursive: true, force: true });
    }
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
  const root = fileURLToPath(new URL('.', import.meta.url));
  const { values } = parseArgs({
    options: {
      mode: { type: 'string' },
      // chrome (default) or firefox: see firefoxManifest().
      target: { type: 'string', default: 'chrome' },
      out: { type: 'string' },
      'rules-dir': { type: 'string' },
      disable: { type: 'string', multiple: true, default: [] },
      domains: { type: 'string', multiple: true, default: [] },
      lists: { type: 'string' },
      exceptions: { type: 'string' },
      // Where the per-list compile reports go (default target/compile-reports).
      'report-dir': { type: 'string' },
    },
  });
  if (values.lists !== undefined && values.domains.length > 0) {
    throw new Error('--lists and --domains cannot be used together');
  }
  if (values.mode !== undefined && values.mode !== 'prod' && values.mode !== 'demo') {
    throw new Error('Unknown build mode: ' + values.mode);
  }
  const mode = values.mode ?? (values.disable.includes('demo') ? 'prod' : 'demo');
  const isProd = mode === 'prod';
  if (values.target !== 'chrome' && values.target !== 'firefox') throw new Error('Unknown target: ' + values.target);
  const firefox = values.target === 'firefox';
  const out = values.out ? resolve(values.out) : resolve(root, (isProd ? 'dist' : 'dist-demo') + (firefox ? '-firefox' : ''));
  const rulesDir = values['rules-dir'] ? resolve(values['rules-dir']) : resolve(root, 'rules');
  await mkdir(out, { recursive: true });

  const [version, template, cleanerSource, shadowFilterSource] = await Promise.all([
    readPackageVersion(root),
    readSourceText(resolve(root, 'runtime/reader.js')),
    readSourceText(resolve(root, 'runtime/cleaners/json-cleaner.js')),
    readSourceText(resolve(root, 'runtime/cleaners/shadow-card-filter.js')),
  ]);

  const assets = new Map();
  const manifest = {
    manifest_version: 3,
    name: 'Quietpage',
    version,
    minimum_chrome_version: '111',
    permissions: ['declarativeNetRequest'],
    declarative_net_request: { rule_resources: [] },
    content_scripts: [],
  };

  const ids = new Set();
  const origins = new Set();
  const dynamicSites = [];
  const ruleFiles = (await readdir(rulesDir))
    .filter((f) => f.endsWith('.json'))
    .sort();

  for (const file of ruleFiles) {
    const raw = JSON.parse(await readFile(resolve(rulesDir, file), 'utf8'));
    const site = normalizeSiteRule(raw, file);
    if (ids.has(site.id) || origins.has(site.origin)) {
      throw new Error('Invalid or duplicate site: ' + file);
    }
    ids.add(site.id);
    origins.add(site.origin);

    if ((isProd && site.id === 'demo') || values.disable.includes(site.id)) {
      continue;
    }

    if (site.blockRules.length > 0) {
      const dnr = site.blockRules.map((rule, index) => {
        const condition = {
          initiatorDomains: [site.hostname],
          requestDomains: rule.domains,
          domainType: 'thirdParty',
          resourceTypes: rule.resourceTypes,
        };
        if (rule.path !== undefined) {
          condition.regexFilter =
            '^https?://[^/]+' + rule.path.replaceAll('.', '\\.') + '([?].*)?$';
        }
        return {
          id: index + 1,
          priority: 1,
          action: { type: 'block' },
          condition,
        };
      });
      assets.set(site.id + '.json', JSON.stringify(dnr, null, 2));
      manifest.declarative_net_request.rule_resources.push({
        id: site.id,
        enabled: true,
        path: site.id + '.json',
      });
    }

    const hasJs = site.jsonRules.length > 0 || site.shadowCardFilters.length > 0;
    const hasCss = site.hideSelectors.length > 0;
    if (hasJs) {
      assets.set(site.id + '.js', bundleReader(template, cleanerSource, site, shadowFilterSource));
    }
    if (hasCss) {
      assets.set(
        site.id + '.css',
        site.hideSelectors.join(', ') + ' { display: none !important; }\n',
      );
    }
    if (hasJs || hasCss) {
      if (isProd) {
        dynamicSites.push({
          id: site.id,
          origin: site.origin,
          ...(hasJs ? { js: site.id + '.js' } : {}),
          ...(hasCss ? { css: site.id + '.css' } : {}),
        });
      } else {
        const csEntry = {
          matches: [site.origin + '/*'],
          all_frames: true,
          run_at: 'document_start',
        };
        if (hasJs) {
          csEntry.world = 'MAIN';
          csEntry.js = [site.id + '.js'];
        }
        if (hasCss) {
          csEntry.css = [site.id + '.css'];
        }
        manifest.content_scripts.push(csEntry);
      }
    }
  }

  for (const id of values.disable) {
    if (!ids.has(id)) throw new Error('Unknown site: ' + id);
  }

  const keepNames = new Set(['manifest.json']);
  /** @type {{ ruleset: string, name: string, homepage: string, license: string, defaultEnabled: boolean, rules?: number, allowRuleIds?: number[], cosmetic?: string, strict?: string, strictHosts?: number }[]} */
  const lists = [];
  const compileJobs = [];
  if (values.lists !== undefined) {
    // One static ruleset per list in the lock file, compiled from the restored list file.
    const { readLock, rulesetId } = await import('./scripts/lists-lock.mjs');
    const lockPath = resolve(values.lists);
    for (const list of readLock(lockPath).lists) {
      const ruleset = rulesetId(list);
      // Element hiding and strict blocking need the background worker, which only
      // production builds have; lists used for strict blocking only are left out of others.
      if (list.strict && !isProd) continue;
      lists.push({
        ruleset,
        name: list.name,
        homepage: `https://github.com/${list.repository}`,
        license: list.license,
        defaultEnabled: list.defaultEnabled,
      });
      compileJobs.push({
        ruleset,
        enabled: list.defaultEnabled,
        // A host list for strict blocking only: no network ruleset.
        strictOnly: Boolean(list.strict),
        inputs: [resolve(dirname(lockPath), list.output)],
        report: resolve(values['report-dir'] ?? resolve(root, 'target', 'compile-reports'), ruleset + '.json'),
        ...(isProd ? { strict: `${STRICT_DIR}/${ruleset}.json` } : {}),
        ...(isProd && !list.strict ? { cosmetic: `${COSMETIC_DIR}/${ruleset}.json` } : {}),
      });
    }
  } else if (values.domains.length > 0) {
    // All given files compiled together into the single `anti_ad` ruleset.
    lists.push({ ruleset: 'anti_ad', name: 'anti_ad', homepage: '', license: '', defaultEnabled: true });
    compileJobs.push({
      ruleset: 'anti_ad',
      enabled: true,
      inputs: values.domains.map((p) => resolve(p)),
      // The compile report goes under Cargo's target/ (git-ignored, never packaged);
      // the compiler prints a one-line summary of it after the rule count.
      report: resolve(root, 'target', 'compile-report.json'),
    });
  }
  if (compileJobs.length > 0) {
    for (const job of compileJobs) {
      if (ids.has(job.ruleset)) throw new Error('Reserved site ID: ' + job.ruleset);
    }
    const defaultExceptionsPath = resolve(root, 'crates/domain-compiler/scoped-exceptions.json');
    const exceptionsPath = values.exceptions
      ? resolve(values.exceptions)
      : existsSync(defaultExceptionsPath)
        ? defaultExceptionsPath
        : null;
    // Start from an empty data directory, so a list that lost its element hiding rules
    // leaves no stale file behind.
    await rm(resolve(out, COSMETIC_DIR), { recursive: true, force: true });
    await rm(resolve(out, STRICT_DIR), { recursive: true, force: true });
    if (compileJobs.some((job) => job.strict)) await mkdir(resolve(out, STRICT_DIR), { recursive: true });
    for (const job of compileJobs) {
      const compilerArgs = [
        'run',
        '--quiet',
        '--locked',
        '-p',
        'domain-compiler',
        '--',
        ...(job.strictOnly
          ? ['--no-network', '--hosts']
          : exceptionsPath ? ['--exceptions', exceptionsPath] : []),
        '--report',
        job.report,
        ...(job.cosmetic ? ['--cosmetic', resolve(out, job.cosmetic)] : []),
        ...(job.strict ? ['--strict', resolve(out, job.strict)] : []),
        ...job.inputs,
        ...(job.strictOnly ? [] : [resolve(out, job.ruleset + '.json')]),
      ];
      execFileSync('cargo', compilerArgs, { cwd: root, stdio: 'inherit' });
      const list = lists.find((entry) => entry.ruleset === job.ruleset);
      if (!job.strictOnly) {
        // The popup counts blocked requests from matched rules, so it needs to know which
        // static rules are allow rules (the scoped exceptions).
        const compiled = JSON.parse(await readFile(resolve(out, job.ruleset + '.json'), 'utf8'));
        list.rules = compiled.length;
        list.allowRuleIds = compiled.filter((rule) => rule.action.type !== 'block').map((rule) => rule.id);
        manifest.declarative_net_request.rule_resources.push({
          id: job.ruleset,
          enabled: job.enabled,
          path: job.ruleset + '.json',
        });
        keepNames.add(job.ruleset + '.json');
      }
      if (job.strict) {
        // Lists without strict blocking hosts get no data file.
        const { hosts } = JSON.parse(await readFile(job.report, 'utf8')).strict.output;
        if (hosts > 0) {
          list.strict = job.strict;
          list.strictHosts = hosts;
          keepNames.add(STRICT_DIR);
        } else if (job.strictOnly) {
          throw new Error(`No strict blocking hosts in ${job.ruleset}`);
        } else {
          await rm(resolve(out, job.strict));
        }
      }
      if (job.cosmetic) {
        // Lists without element hiding rules get no data file.
        const { output } = JSON.parse(await readFile(job.report, 'utf8')).cosmetic;
        if (output.genericSelectors + output.siteSelectors > 0) {
          list.cosmetic = job.cosmetic;
          keepNames.add(COSMETIC_DIR);
        } else {
          await rm(resolve(out, job.cosmetic));
        }
      }
    }
  }
  // Tracking parameters: the $removeparam rules of the lists plus the built-in list, as one
  // redirect rule in its own ruleset. Production builds only, which have the settings page
  // that switches it.
  let trackingParams = null;
  if (isProd && values.lists !== undefined) {
    if (ids.has(TRACKING_PARAMS_RULESET)) throw new Error('Reserved site ID: ' + TRACKING_PARAMS_RULESET);
    const lockPath = resolve(values.lists);
    const { readLock } = await import('./scripts/lists-lock.mjs');
    const reportDir = values['report-dir'] ?? resolve(root, 'target', 'compile-reports');
    const namesPath = resolve(root, 'target', 'tracking-params.json');
    await mkdir(dirname(namesPath), { recursive: true });
    execFileSync('cargo', [
      'run', '--quiet', '--locked', '-p', 'domain-compiler', '--',
      '--no-network',
      '--params', namesPath,
      '--report', resolve(reportDir, TRACKING_PARAMS_RULESET + '.json'),
      ...readLock(lockPath).lists.filter((list) => !list.strict).map((list) => resolve(dirname(lockPath), list.output)),
      resolve(root, TRACKING_PARAMS_LIST),
    ], { cwd: root, stdio: 'inherit' });
    const params = JSON.parse(await readFile(namesPath, 'utf8'));
    await writeFile(resolve(out, TRACKING_PARAMS_RULESET + '.json'), JSON.stringify(trackingParamsRules(params), null, 2) + '\n');
    manifest.declarative_net_request.rule_resources.push({ id: TRACKING_PARAMS_RULESET, enabled: true, path: TRACKING_PARAMS_RULESET + '.json' });
    keepNames.add(TRACKING_PARAMS_RULESET + '.json');
    trackingParams = { ruleset: TRACKING_PARAMS_RULESET, params: params.length };
  }

  const hasCosmetic = lists.some((list) => list.cosmetic !== undefined);
  if (!hasCosmetic) await rm(resolve(out, COSMETIC_DIR), { recursive: true, force: true });
  const hasStrict = lists.some((list) => list.strict !== undefined);
  if (!hasStrict) await rm(resolve(out, STRICT_DIR), { recursive: true, force: true });

  if (!manifest.content_scripts.length) delete manifest.content_scripts;
  if (!manifest.declarative_net_request.rule_resources.length) {
    delete manifest.declarative_net_request;
    manifest.permissions = [];
  }

  // The background worker keeps the stored settings applied (list rulesets, pause and
  // custom rules, site script registrations). Builds with block lists also get the popup,
  // the options page and their translations.
  const hasUi = isProd && compileJobs.length > 0;
  const needsRuntime = hasUi || (isProd && dynamicSites.length > 0);
  const needsScripting = isProd && (dynamicSites.length > 0 || hasCosmetic || hasStrict);
  if (hasUi) manifest.permissions.push('activeTab');
  if (needsRuntime) {
    if (!manifest.permissions.includes('declarativeNetRequest')) {
      manifest.permissions.unshift('declarativeNetRequest');
    }
    manifest.permissions.push('storage');
    const read = (path) => readSourceText(resolve(root, path));
    const [pauseSyncTemplate, listsTemplate] = await Promise.all([read('runtime/pause-sync.js'), read('runtime/lists.js')]);
    const sources = {
      'background.js': await read('background.js'),
      'pause-sync.js': bundlePauseSync(pauseSyncTemplate, dynamicSites),
      'settings.js': await read('runtime/settings.js'),
      'custom-rules.js': await read('runtime/custom-rules.js'),
      'selector.js': await read('runtime/selector.js'),
      'lists.js': bundleLists(listsTemplate, lists, trackingParams),
      'cosmetic.js': await read('runtime/cosmetic.js'),
      'strict.js': await read('runtime/strict.js'),
    };
    const swHash = createHash('sha256');
    for (const name of RUNTIME_MODULES) {
      swHash.update(sources[name]).update('\0');
      assets.set(name, sources[name]);
    }
    manifest.background = { service_worker: `background.js?v=${swHash.digest('hex').slice(0, 8)}`, type: 'module' };
  }
  if (needsScripting) {
    manifest.permissions.push('scripting');
    // Element hiding runs on every site and strict blocking redirects navigations to any
    // site, so both need access to all of them; otherwise only the origins of the site scripts.
    manifest.host_permissions = hasCosmetic || hasStrict
      ? ['<all_urls>']
      : [...new Set(dynamicSites.map((s) => s.origin + '/*'))].sort();
  }
  if (hasCosmetic) {
    assets.set(COSMETIC_CONTENT_SCRIPT, await readSourceText(resolve(root, 'runtime', COSMETIC_CONTENT_SCRIPT)));
  }
  if (hasUi) {
    manifest.default_locale = 'en';
    manifest.description = '__MSG_extensionDescription__';
    manifest.action = { default_popup: 'popup.html', default_title: '__MSG_actionTitle__' };
    manifest.options_ui = { page: 'options.html', open_in_tab: true };
    assets.set('i18n.js', await readSourceText(resolve(root, 'runtime/i18n.js')));
    for (const name of UI_FILES) {
      assets.set(name, await readSourceText(resolve(root, name.split('.')[0], name)));
    }
    if (hasCosmetic) assets.set(PICKER_SCRIPT, await readSourceText(resolve(root, 'runtime', PICKER_SCRIPT)));
    if (hasStrict) {
      for (const name of STRICT_FILES) assets.set(name, await readSourceText(resolve(root, 'blocked', name)));
      // Blocked navigations are redirected to the warning page, so pages must be able to load it.
      manifest.web_accessible_resources = [{ resources: ['blocked.html'], matches: ['<all_urls>'] }];
    }
    for (const locale of (await readdir(resolve(root, 'locales'))).sort()) {
      const messages = JSON.parse(await readFile(resolve(root, 'locales', locale, 'messages.json'), 'utf8'));
      assets.set(`_locales/${locale}/messages.json`, JSON.stringify(messages, null, 2) + '\n');
    }
  }

  await rm(resolve(out, '_locales'), { recursive: true, force: true });
  for (const [name, body] of assets) {
    keepNames.add(name.split('/')[0]);
    await mkdir(dirname(resolve(out, name)), { recursive: true });
    await writeFile(resolve(out, name), body);
  }
  await writeFile(resolve(out, 'manifest.json'), JSON.stringify(firefox ? firefoxManifest(manifest) : manifest, null, 2));
  await pruneStaleBuildFiles(out, keepNames);
  console.log('Built', out);
}

if (isEntrypoint(import.meta.url)) {
  await main();
}
