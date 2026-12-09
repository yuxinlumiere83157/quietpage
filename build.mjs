import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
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
      out: { type: 'string' },
      'rules-dir': { type: 'string' },
      disable: { type: 'string', multiple: true, default: [] },
      domains: { type: 'string', multiple: true, default: [] },
      exceptions: { type: 'string' },
    },
  });
  if (values.mode !== undefined && values.mode !== 'prod' && values.mode !== 'demo') {
    throw new Error('Unknown build mode: ' + values.mode);
  }
  const mode = values.mode ?? (values.disable.includes('demo') ? 'prod' : 'demo');
  const isProd = mode === 'prod';
  const out = values.out ? resolve(values.out) : resolve(root, isProd ? 'dist' : 'dist-demo');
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
  if (values.domains.length > 0) {
    if (ids.has('anti_ad')) throw new Error('Reserved site ID: anti_ad');
    const defaultExceptionsPath = resolve(root, 'crates/domain-compiler/scoped-exceptions.json');
    const exceptionsPath = values.exceptions
      ? resolve(values.exceptions)
      : existsSync(defaultExceptionsPath)
        ? defaultExceptionsPath
        : null;
    // The compile report goes under Cargo's target/ (git-ignored, never packaged);
    // the compiler prints a one-line summary of it after the rule count.
    const reportPath = resolve(root, 'target', 'compile-report.json');
    const compilerArgs = [
      'run',
      '--quiet',
      '--locked',
      '-p',
      'domain-compiler',
      '--',
      ...(exceptionsPath ? ['--exceptions', exceptionsPath] : []),
      '--report',
      reportPath,
      ...values.domains.map((p) => resolve(p)),
      resolve(out, 'anti_ad.json'),
    ];
    execFileSync('cargo', compilerArgs, { cwd: root, stdio: 'inherit' });
    manifest.declarative_net_request.rule_resources.push({
      id: 'anti_ad',
      enabled: true,
      path: 'anti_ad.json',
    });
    keepNames.add('anti_ad.json');
  }

  if (!manifest.content_scripts.length) delete manifest.content_scripts;
  if (!manifest.declarative_net_request.rule_resources.length) {
    delete manifest.declarative_net_request;
    manifest.permissions = [];
  }

  if (isProd && values.domains.length > 0) {
    manifest.permissions.push('activeTab');
    manifest.action = { default_popup: 'popup.html', default_title: 'Quietpage · 站点过滤' };
    for (const name of ['popup.js', 'popup.html']) {
      assets.set(name, await readSourceText(resolve(root, 'popup', name)));
    }
  }

  if (isProd && dynamicSites.length > 0) {
    if (!manifest.permissions.includes('declarativeNetRequest')) {
      manifest.permissions.unshift('declarativeNetRequest');
    }
    manifest.permissions.push('scripting');
    manifest.host_permissions = [...new Set(dynamicSites.map((s) => s.origin + '/*'))].sort();
    const [backgroundSource, pauseSyncTemplate] = await Promise.all([
      readSourceText(resolve(root, 'background.js')),
      readSourceText(resolve(root, 'runtime/pause-sync.js')),
    ]);
    const pauseSyncSource = bundlePauseSync(pauseSyncTemplate, dynamicSites);
    const swVersion = createHash('sha256')
      .update(backgroundSource)
      .update('\0')
      .update(pauseSyncSource)
      .digest('hex')
      .slice(0, 8);
    manifest.background = { service_worker: `background.js?v=${swVersion}`, type: 'module' };
    assets.set('background.js', backgroundSource);
    assets.set('pause-sync.js', pauseSyncSource);
  }

  for (const [name, body] of assets) {
    keepNames.add(name);
    await writeFile(resolve(out, name), body);
  }
  await writeFile(resolve(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
  await pruneStaleBuildFiles(out, keepNames);
  console.log('Built', out);
}

if (isEntrypoint(import.meta.url)) {
  await main();
}
