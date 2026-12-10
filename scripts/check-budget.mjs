import { realpathSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Explicit allowlists: any other API permission, and any host permission other than the
// site script origins or (with element hiding) <all_urls>, fails the check.
const BASE_ALLOWED_PERMISSIONS = new Set(['declarativeNetRequest', 'activeTab', 'storage']);
const SCRIPTED_ALLOWED_PERMISSIONS = new Set(['declarativeNetRequest', 'activeTab', 'storage', 'scripting']);
/** The only host permission element hiding may add: it runs on every site. */
export const COSMETIC_HOST_PERMISSIONS = Object.freeze(['<all_urls>']);
const ALWAYS_FORBIDDEN_MANIFEST_KEYS = [
  'content_scripts',
  'optional_permissions',
  'optional_host_permissions',
  'devtools_page',
  'options_page',
  'side_panel',
  'sandbox',
];
const SCRIPT_OR_STYLE_EXTS = new Set(['.js', '.mjs', '.cjs', '.css', '.html', '.htm']);
const POPUP_MAX_BYTES = 12288;
const OPTIONS_MAX_BYTES = 16384;
const RUNTIME_MAX_BYTES = 65536;
const SITE_ASSET_MAX_BYTES = 16384;
const COSMETIC_SCRIPT_MAX_BYTES = 8192;
const COSMETIC_DATA_MAX_BYTES = 3 * 1024 * 1024;
const COSMETIC_SCRIPT = 'cosmetic-content.js';
const PICKER_SCRIPT = 'picker.js';
const PICKER_SCRIPT_MAX_BYTES = 24576;
const COSMETIC_DATA_RE = /^cosmetic\/([a-z][a-z0-9_]*)\.json$/;
const STRICT_DATA_RE = /^strict\/([a-z][a-z0-9_]*)\.json$/;
const STRICT_DATA_MAX_BYTES = 1024 * 1024;
const WARNING_PAGE_FILES = ['blocked.html', 'blocked.js'];
const WARNING_PAGE_MAX_BYTES = 8192;
/** The only web accessible resource: the warning page that blocked navigations open. */
export const STRICT_WEB_ACCESSIBLE_RESOURCES = Object.freeze([{ resources: ['blocked.html'], matches: ['<all_urls>'] }]);
/** The ruleset that removes tracking parameters: redirect rules for top-level navigations. */
export const TRACKING_PARAMS_RULESET = 'tracking_params';
const TRACKING_PARAMS_MAX = 200;

/**
 * Problems with the rules of the tracking parameter ruleset; empty when it has the expected
 * shape: two redirect rules per parameter (`?name^`, `&name^`) for main_frame requests, each
 * removing the same list of parameters.
 */
export function trackingParamsErrors(rules) {
  const params = rules[0]?.action?.redirect?.transform?.queryTransform?.removeParams;
  const listed = JSON.stringify(params);
  const ok = Array.isArray(params) && params.length > 0 && params.length <= TRACKING_PARAMS_MAX &&
    params.every((name) => typeof name === 'string' && /^[A-Za-z0-9_.-]+$/.test(name)) &&
    rules.length === 2 * params.length &&
    rules.every((rule) =>
      Object.keys(rule).sort().join() === 'action,condition,id,priority' &&
      rule.action.type === 'redirect' &&
      JSON.stringify(rule.action.redirect) === JSON.stringify({ transform: { queryTransform: { removeParams: params } } }) &&
      Object.keys(rule.condition).sort().join() === 'isUrlFilterCaseSensitive,resourceTypes,urlFilter' &&
      rule.condition.isUrlFilterCaseSensitive === true &&
      JSON.stringify(rule.condition.resourceTypes) === '["main_frame"]' &&
      /^[?&][A-Za-z0-9_.-]+\^$/.test(rule.condition.urlFilter) &&
      params.includes(rule.condition.urlFilter.slice(1, -1))) &&
    new Set(rules.map((rule) => rule.condition.urlFilter)).size === rules.length;
  return ok && listed ? [] : [`${TRACKING_PARAMS_RULESET}: expected two redirect rules per parameter that remove up to ${TRACKING_PARAMS_MAX} query parameters from main_frame requests`];
}

/** Modules of the background worker; the popup and the options page import them too. */
export const RUNTIME_FILES = ['background.js', 'pause-sync.js', 'settings.js', 'custom-rules.js', 'selector.js', 'lists.js', 'cosmetic.js', 'strict.js'];
const POPUP_FILES = ['popup.html', 'popup.js'];
const OPTIONS_FILES = ['options.html', 'options.js'];
const UI_SHARED_FILES = ['i18n.js'];

/**
 * Recursively collect all files under `dir`, returning `{ relPath, size, fullPath }` sorted by `relPath`.
 * `relPath` uses POSIX forward slashes relative to `dir`.
 */
async function collectFiles(dir, base = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(fullPath, base)));
    } else if (entry.isFile()) {
      const info = await stat(fullPath);
      const relPath = relative(base, fullPath).split('\\').join('/');
      files.push({ relPath, size: info.size, fullPath });
    }
  }
  return files.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function normalizeResourcePath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return null;
  const normalized = posix.normalize(rawPath.replaceAll('\\', '/')).replace(/^\/+/, '');
  if (normalized === '..' || normalized.startsWith('../') || posix.isAbsolute(rawPath)) {
    return null;
  }
  return normalized;
}

function isWildcardHostPermission(pattern) {
  if (typeof pattern !== 'string') return false;
  if (
    pattern === '<all_urls>' ||
    pattern === '*://*/*' ||
    pattern === 'http://*/*' ||
    pattern === 'https://*/*'
  ) {
    return true;
  }
  const match = /^([^:]+):\/\/([^/]+)(\/.*)?$/.exec(pattern);
  if (!match) return false;
  const [, scheme, host] = match;
  return scheme.includes('*') || host.includes('*');
}

const MODULE_SERVICE_WORKER_RE = /^background\.js(?:\?v=[0-9a-f]{8})?$/;

/**
 * The background modules run as a service worker in Chrome and as an event page in Firefox
 * builds, which are the builds with `browser_specific_settings.gecko`.
 */
function isExactModuleBackground(background, firefox) {
  if (background === null || typeof background !== 'object' || Array.isArray(background)) {
    return false;
  }
  const keys = Object.keys(background);
  if (keys.length !== 2 || background.type !== 'module') return false;
  if (firefox) {
    return Array.isArray(background.scripts) && background.scripts.length === 1 && background.scripts[0] === 'background.js';
  }
  return typeof background.service_worker === 'string' && MODULE_SERVICE_WORKER_RE.test(background.service_worker);
}

/** Problems with the Firefox-only manifest keys; Chrome builds must not have them. */
export function firefoxManifestErrors(manifest) {
  const settings = manifest.browser_specific_settings;
  if (settings === undefined) return [];
  const errors = [];
  const gecko = settings?.gecko;
  if (Object.keys(settings ?? {}).join() !== 'gecko' || gecko === null || typeof gecko !== 'object') {
    return ['manifest.browser_specific_settings must hold only gecko'];
  }
  if (typeof gecko.id !== 'string' || !/^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/.test(gecko.id)) {
    errors.push('manifest.browser_specific_settings.gecko.id must be a braced UUID');
  }
  if (typeof gecko.strict_min_version !== 'string') errors.push('manifest.browser_specific_settings.gecko.strict_min_version is required');
  if (JSON.stringify(gecko.data_collection_permissions) !== JSON.stringify({ required: ['none'] })) {
    errors.push('manifest.browser_specific_settings.gecko.data_collection_permissions must be { required: ["none"] }');
  }
  if (manifest.minimum_chrome_version !== undefined) errors.push('Firefox builds have no minimum_chrome_version');
  return errors;
}

/**
 * Read enabled production site descriptors from `rulesDir/*.json`.
 * Ignores `demo` and any site ID listed in `disabledIds`.
 */
export async function loadEnabledSites(rulesDir, disabledIds = []) {
  const disabled = new Set(disabledIds);
  const entries = await readdir(rulesDir, { withFileTypes: true });
  const ruleFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();

  const sites = [];
  for (const file of ruleFiles) {
    const raw = JSON.parse(await readFile(resolve(rulesDir, file), 'utf8'));
    if (
      raw === null ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      typeof raw.id !== 'string' ||
      raw.id.length === 0 ||
      typeof raw.origin !== 'string' ||
      raw.origin.length === 0
    ) {
      throw new Error(`Invalid site rule file: ${file}`);
    }
    if (raw.id === 'demo' || disabled.has(raw.id)) {
      continue;
    }
    const hasJs =
      (Array.isArray(raw.jsonRules) && raw.jsonRules.length > 0) ||
      (typeof raw.jsonPath === 'string' && raw.jsonPath.length > 0) ||
      (Array.isArray(raw.shadowCardFilters) && raw.shadowCardFilters.length > 0);
    const hasCss =
      (typeof raw.hideClass === 'string' && raw.hideClass.length > 0) ||
      (Array.isArray(raw.hideClasses) && raw.hideClasses.length > 0) ||
      (Array.isArray(raw.hideSelectors) && raw.hideSelectors.length > 0);
    const hasDnr =
      (Array.isArray(raw.blockRules) && raw.blockRules.length > 0) ||
      (typeof raw.thirdParty === 'string' && raw.thirdParty.length > 0);

    sites.push({
      id: raw.id,
      origin: raw.origin,
      hasJs,
      hasCss,
      hasDnr,
    });
  }
  return sites;
}

/**
 * Validate a built extension directory against the dynamic site-aware production budget.
 * Returns `{ ok, metrics, errors }`.
 */
export async function checkBudget(distDir, options = {}) {
  const targetDir = resolve(distDir);
  const sites = Array.isArray(options?.sites) ? options.sites : [];
  const scriptedSites = sites.filter((site) => Boolean(site?.hasJs || site?.hasCss));
  const dnrSites = sites.filter((site) => Boolean(site?.hasDnr));
  const errors = [];

  let dirStat;
  try {
    dirStat = await stat(targetDir);
  } catch {
    return {
      ok: false,
      metrics: { files: 0, bytes: 0, rules: 0, blockRules: 0, allowRules: 0, requestDomains: 0, jsFiles: 0, cssFiles: 0, backgroundEntries: 0 },
      errors: [`Distribution directory does not exist: ${targetDir}`],
    };
  }
  if (!dirStat.isDirectory()) {
    return {
      ok: false,
      metrics: { files: 0, bytes: 0, rules: 0, blockRules: 0, allowRules: 0, requestDomains: 0, jsFiles: 0, cssFiles: 0, backgroundEntries: 0 },
      errors: [`Target path is not a directory: ${targetDir}`],
    };
  }

  // Loading an unpacked extension causes Chromium to write its own binary DNR index.
  const diskFiles = await collectFiles(targetDir);
  const actualFiles = diskFiles.filter((file) =>
    !/^_metadata\/generated_indexed_rulesets\/_ruleset[0-9]+$/.test(file.relPath)
  );
  const fileMap = new Map(actualFiles.map((f) => [f.relPath, f]));
  const totalBytes = actualFiles.reduce((sum, f) => sum + f.size, 0);
  // Element hiding: per-list data files and the content script that asks for them.
  const cosmeticDataFiles = actualFiles.filter((file) => COSMETIC_DATA_RE.test(file.relPath));
  const hasCosmetic = cosmeticDataFiles.length > 0 || fileMap.has(COSMETIC_SCRIPT);
  // Strict blocking: per-list host files and the warning page.
  const strictDataFiles = actualFiles.filter((file) => STRICT_DATA_RE.test(file.relPath));
  const hasStrict = strictDataFiles.length > 0 || WARNING_PAGE_FILES.some((path) => fileMap.has(path));
  const hasScriptedSites = scriptedSites.length > 0 || hasCosmetic || hasStrict;

  let jsFiles = 0;
  let cssFiles = 0;
  for (const file of actualFiles) {
    const lower = file.relPath.toLowerCase();
    if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) jsFiles++;
    if (lower.endsWith('.css')) cssFiles++;
  }

  const manifestEntry = fileMap.get('manifest.json');
  if (!manifestEntry) {
    errors.push('Missing required file: manifest.json');
    return {
      ok: false,
      metrics: {
        files: actualFiles.length,
        bytes: totalBytes,
        rules: 0,
        blockRules: 0,
        allowRules: 0,
        requestDomains: 0,
        jsFiles,
        cssFiles,
        backgroundEntries: 0,
      },
      errors,
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestEntry.fullPath, 'utf8'));
  } catch (err) {
    errors.push(`Invalid manifest.json: ${err.message}`);
    return {
      ok: false,
      metrics: {
        files: actualFiles.length,
        bytes: totalBytes,
        rules: 0,
        blockRules: 0,
        allowRules: 0,
        requestDomains: 0,
        jsFiles,
        cssFiles,
        backgroundEntries: 0,
      },
      errors,
    };
  }

  // Check permissions for expansion
  const allowedPermissions = hasScriptedSites
    ? SCRIPTED_ALLOWED_PERMISSIONS
    : BASE_ALLOWED_PERMISSIONS;
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  for (const perm of permissions) {
    if (!allowedPermissions.has(perm)) {
      errors.push(`Permission expansion not allowed: ${perm}`);
    }
  }
  if (hasScriptedSites && !permissions.includes('scripting')) {
    errors.push('Enabled site scripts/styles require scripting permission');
  }

  errors.push(...firefoxManifestErrors(manifest));

  // Check always-forbidden manifest fields (content_scripts is forbidden in both states)
  for (const key of ALWAYS_FORBIDDEN_MANIFEST_KEYS) {
    const val = manifest[key];
    if (val === undefined) continue;
    if (!hasScriptedSites && Array.isArray(val) && val.length === 0) continue;
    if (key === 'optional_permissions' || key === 'optional_host_permissions') {
      errors.push(`Permission expansion not allowed in manifest.${key}`);
    } else {
      errors.push(`Disallowed manifest field in production baseline: ${key}`);
    }
  }

  // Check background & host_permissions according to state
  let backgroundEntries = manifest.background !== undefined ? 1 : 0;
  const expectedFiles = new Set(['manifest.json']);
  const expectedJsFiles = new Set();
  const expectedCssFiles = new Set();

  const hasPopup = manifest.action?.default_popup === 'popup.html';
  if (manifest.action?.default_popup !== undefined && !hasPopup) {
    errors.push('Disallowed manifest field in production baseline: action.default_popup');
  }
  // The background worker applies the stored settings; it exists when there is a popup
  // (settings UI) or site scripts to register, and never otherwise.
  const needsRuntime = hasScriptedSites || hasPopup;
  if (!needsRuntime && manifest.background !== undefined) {
    errors.push('Background entry is not allowed in production manifest');
  }
  if (!needsRuntime && permissions.includes('storage')) {
    errors.push('Permission expansion not allowed: storage');
  }
  if (needsRuntime) {
    if (!isExactModuleBackground(manifest.background, manifest.browser_specific_settings !== undefined)) {
      errors.push(manifest.browser_specific_settings !== undefined
        ? "manifest.background must be { scripts: ['background.js'], type: 'module' }"
        : "manifest.background must be { service_worker: 'background.js', type: 'module' }");
    }
    if (!permissions.includes('storage')) errors.push('The background worker requires the storage permission');
    for (const path of RUNTIME_FILES) {
      expectedFiles.add(path);
      expectedJsFiles.add(path);
      if (!fileMap.has(path)) {
        errors.push(`Missing required background file: ${path}`);
      }
    }
    const runtimeBytes = RUNTIME_FILES.reduce((sum, path) => sum + (fileMap.get(path)?.size || 0), 0);
    if (runtimeBytes > RUNTIME_MAX_BYTES) {
      errors.push(`Background modules exceed 64 KiB budget: ${runtimeBytes} bytes`);
    }
  }

  const rawHostPerms = manifest.host_permissions;
  if (!hasScriptedSites) {
    if (rawHostPerms !== undefined && !(Array.isArray(rawHostPerms) && rawHostPerms.length === 0)) {
      errors.push('Permission expansion not allowed in manifest.host_permissions');
    }
  } else if (!Array.isArray(rawHostPerms) || rawHostPerms.some((pattern) => typeof pattern !== 'string')) {
    errors.push('manifest.host_permissions must be an array of match patterns');
  } else if (hasCosmetic || hasStrict) {
    // Element hiding and strict blocking: exactly <all_urls>, which also covers the site script origins.
    if (rawHostPerms.join('\n') !== COSMETIC_HOST_PERMISSIONS.join('\n')) {
      errors.push(`Element hiding and strict blocking require host_permissions to be exactly ${JSON.stringify(COSMETIC_HOST_PERMISSIONS)}, got ${JSON.stringify(rawHostPerms)}`);
    }
  } else {
    // Site scripts only: exactly their origins + '/*', no wildcards.
    const expectedHosts = [...new Set(scriptedSites.map((site) => `${site.origin}/*`))].sort();
    const actualHosts = [...new Set(rawHostPerms)].sort();
    for (const pattern of actualHosts) {
      if (isWildcardHostPermission(pattern)) errors.push(`Wildcard host_permissions pattern not allowed: ${pattern}`);
    }
    for (const expected of expectedHosts) {
      if (!actualHosts.includes(expected)) errors.push(`Missing required host_permissions entry: ${expected}`);
    }
    for (const actual of actualHosts) {
      if (!expectedHosts.includes(actual)) errors.push(`Unexpected host_permissions entry not allowed: ${actual}`);
    }
  }
  if (hasScriptedSites) {
    // State B: per-site JS & CSS files and 16 KiB single-file budgets
    for (const site of sites) {
      if (site?.hasJs) {
        const jsPath = `${site.id}.js`;
        expectedFiles.add(jsPath);
        expectedJsFiles.add(jsPath);
        const jsFile = fileMap.get(jsPath);
        if (!jsFile) {
          errors.push(`Missing required site script file: ${jsPath}`);
        } else if (jsFile.size > SITE_ASSET_MAX_BYTES) {
          errors.push(`Site script ${jsPath} exceeds 16 KiB budget: ${jsFile.size} bytes`);
        }
      }
      if (site?.hasCss) {
        const cssPath = `${site.id}.css`;
        expectedFiles.add(cssPath);
        expectedCssFiles.add(cssPath);
        const cssFile = fileMap.get(cssPath);
        if (!cssFile) {
          errors.push(`Missing required site stylesheet file: ${cssPath}`);
        } else if (cssFile.size > SITE_ASSET_MAX_BYTES) {
          errors.push(`Site stylesheet ${cssPath} exceeds 16 KiB budget: ${cssFile.size} bytes`);
        }
      }
    }
  }

  if (hasCosmetic) {
    await checkCosmetic(fileMap, cosmeticDataFiles, manifest, expectedFiles, expectedJsFiles, errors);
  }
  if (hasStrict) {
    await checkStrict(fileMap, strictDataFiles, manifest, expectedFiles, expectedJsFiles, errors);
  } else if (manifest.web_accessible_resources !== undefined) {
    errors.push('manifest.web_accessible_resources is only allowed for the strict blocking warning page');
  }

  const optionsUi = manifest.options_ui;
  const hasOptions = optionsUi !== undefined;
  if (hasOptions && !(hasPopup && optionsUi?.page === 'options.html' && optionsUi.open_in_tab === true &&
      Object.keys(optionsUi).length === 2)) {
    errors.push("manifest.options_ui must be { page: 'options.html', open_in_tab: true } next to the popup");
  }
  if (hasPopup) {
    const sizeOf = (paths) => paths.reduce((sum, path) => sum + (fileMap.get(path)?.size || 0), 0);
    for (const path of [...POPUP_FILES, ...OPTIONS_FILES, ...UI_SHARED_FILES]) {
      expectedFiles.add(path);
      if (path.endsWith('.js')) expectedJsFiles.add(path);
      if (!fileMap.has(path)) errors.push('Missing popup or options file: ' + path);
    }
    if (sizeOf(POPUP_FILES) > POPUP_MAX_BYTES) errors.push('Popup exceeds 12 KiB budget');
    if (sizeOf(OPTIONS_FILES) > OPTIONS_MAX_BYTES) errors.push('Options page exceeds 16 KiB budget');
    if (hasCosmetic) {
      // The element picker comes with element hiding and the popup that starts it.
      expectedFiles.add(PICKER_SCRIPT);
      expectedJsFiles.add(PICKER_SCRIPT);
      const picker = fileMap.get(PICKER_SCRIPT);
      if (!picker) errors.push(`Missing element picker script: ${PICKER_SCRIPT}`);
      else if (picker.size > PICKER_SCRIPT_MAX_BYTES) errors.push(`${PICKER_SCRIPT} exceeds 24 KiB budget: ${picker.size} bytes`);
    }
    if (!permissions.includes('activeTab')) errors.push('Popup requires activeTab');
    if (!hasOptions) errors.push('The popup requires manifest.options_ui');
    await checkLocales(manifest, fileMap, expectedFiles, errors);
  } else if (permissions.includes('activeTab')) {
    errors.push('activeTab requires the site popup');
  }

  // Verify declared DNR rule resources and count rules / requestDomains
  const ruleResources = manifest.declarative_net_request?.rule_resources;
  const declaredDnrPaths = new Set();
  let ruleCount = 0;
  let blockRuleCount = 0;
  let allowRuleCount = 0;
  let hasTrackingParams = false;
  const requestDomains = new Set();

  if (!Array.isArray(ruleResources) || ruleResources.length === 0) {
    errors.push('Missing declarative_net_request.rule_resources in manifest.json');
  } else {
    for (const res of ruleResources) {
      const normPath = normalizeResourcePath(res?.path);
      if (!normPath) {
        errors.push(`Invalid DNR resource path: ${JSON.stringify(res?.path)}`);
        continue;
      }
      declaredDnrPaths.add(normPath);
      expectedFiles.add(normPath);
      const diskFile = fileMap.get(normPath);
      if (!diskFile) {
        errors.push(`Missing DNR resource file on disk: ${normPath}`);
        continue;
      }
      if (!normPath.toLowerCase().endsWith('.json')) {
        errors.push(`DNR resource must be a .json file: ${normPath}`);
        continue;
      }
      try {
        const rules = JSON.parse(await readFile(diskFile.fullPath, 'utf8'));
        if (!Array.isArray(rules)) {
          errors.push(`DNR resource must be a JSON array: ${normPath}`);
          continue;
        }
        ruleCount += rules.length;
        if (res.id === TRACKING_PARAMS_RULESET) {
          hasTrackingParams = true;
          errors.push(...trackingParamsErrors(rules));
        } else if (rules.some((rule) => !['block', 'allow'].includes(rule?.action?.type))) {
          errors.push(`Only block and allow rules are allowed in ${normPath}`);
        }
        const seenIds = new Set();
        for (const rule of rules) {
          if (Number.isInteger(rule?.id) && rule.id > 0) {
            if (seenIds.has(rule.id)) {
              errors.push(`Duplicate DNR rule ID ${rule.id} in ${normPath}`);
            }
            seenIds.add(rule.id);
          }
          const actionType = rule?.action?.type;
          if (actionType === 'block') {
            blockRuleCount++;
          } else if (actionType === 'allow') {
            allowRuleCount++;
          }
          const domains = rule?.condition?.requestDomains;
          if (Array.isArray(domains)) {
            for (const domain of domains) {
              if (typeof domain === 'string' && domain.length > 0) {
                requestDomains.add(domain);
              }
            }
          }
        }
      } catch (err) {
        errors.push(`Invalid DNR JSON in ${normPath}: ${err.message}`);
      }
    }
  }
  // Chrome only redirects requests to hosts the extension has access to.
  if (hasTrackingParams && !(hasCosmetic || hasStrict)) {
    errors.push(`Tracking parameter removal requires host_permissions ${JSON.stringify(COSMETIC_HOST_PERMISSIONS)} with element hiding or strict blocking`);
  }

  for (const site of dnrSites) {
    const siteDnrPath = `${site.id}.json`;
    if (!declaredDnrPaths.has(siteDnrPath)) {
      errors.push(`Missing site DNR resource in declarative_net_request.rule_resources: ${siteDnrPath}`);
    }
  }

  // Verify no extra files or scripts/styles exist on disk
  for (const file of actualFiles) {
    if (!expectedFiles.has(file.relPath)) {
      const ext = posix.extname(file.relPath.toLowerCase());
      if (SCRIPT_OR_STYLE_EXTS.has(ext)) {
        errors.push(`Extra script/style/document file not allowed: ${file.relPath}`);
      } else {
        errors.push(`Unexpected extra file in dist: ${file.relPath}`);
      }
    }
  }

  if (jsFiles > expectedJsFiles.size) {
    errors.push(`JS file budget exceeded: expected ${expectedJsFiles.size}, found ${jsFiles}`);
  }
  if (cssFiles > expectedCssFiles.size) {
    errors.push(`CSS file budget exceeded: expected ${expectedCssFiles.size}, found ${cssFiles}`);
  }

  return {
    ok: errors.length === 0,
    metrics: {
      files: actualFiles.length,
      bytes: totalBytes,
      rules: ruleCount,
      blockRules: blockRuleCount,
      allowRules: allowRuleCount,
      requestDomains: requestDomains.size,
      jsFiles,
      cssFiles,
      backgroundEntries,
    },
    expectedFiles: [...expectedFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ignoredMetadataFiles: diskFiles
      .filter((file) => /^_metadata\/generated_indexed_rulesets\/_ruleset[0-9]+$/.test(file.relPath))
      .map((file) => file.relPath)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    errors,
  };
}

/**
 * A selector that cannot end its rule early: no newline, no comment, and braces or semicolons
 * only inside quoted strings (`[data-x^="{"]`). The compiler has already parsed every selector;
 * this guards the data files against anything that would change the injected stylesheet.
 */
export function isHideSelector(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return false;
  if (/[\r\n]/.test(value) || value.includes('/*')) return false;
  let quote = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '\\') {
      i++;
    } else if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '{' || char === '}' || char === ';') {
      return false;
    }
  }
  return quote === null;
}

function isStringArray(value, check) {
  return Array.isArray(value) && value.every(check);
}

/** Problems with one list's element hiding data, as written by the compiler. */
export function cosmeticDataErrors(data) {
  const errors = [];
  const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const isHost = (value) => typeof value === 'string' && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value);
  // Site rules are also keyed by wildcard sites (`name.*`); page exceptions are not.
  const isSite = (value) => isHost(value) || (typeof value === 'string' && /^[a-z0-9-]+(\.[a-z0-9-]+)*\.\*$/.test(value));
  if (!isMap(data) || Object.keys(data).sort().join() !== 'elemHide,generic,genericHide,sites') {
    return ['expected { generic, sites, genericHide, elemHide }'];
  }
  const { generic, sites } = data;
  if (!isMap(generic) || Object.keys(generic).sort().join() !== 'classes,ids,other') {
    errors.push('generic must be { ids, classes, other }');
  } else {
    for (const key of ['ids', 'classes']) {
      if (!isMap(generic[key]) || !Object.values(generic[key]).every((list) => isStringArray(list, isHideSelector))) {
        errors.push(`generic.${key} must map names to selector arrays`);
      }
    }
    if (!isStringArray(generic.other, isHideSelector)) errors.push('generic.other must be a selector array');
  }
  if (!isMap(sites)) {
    errors.push('sites must be an object');
  } else {
    for (const [host, rules] of Object.entries(sites)) {
      const keys = Object.keys(rules ?? {});
      if (!isSite(host) || !isMap(rules) || keys.length === 0 ||
          keys.some((key) => !['hide', 'allow', 'exclude', 'genericExclude'].includes(key)) ||
          !Object.values(rules).every((list) => isStringArray(list, isHideSelector))) {
        errors.push(`invalid site entry: ${host}`);
        break;
      }
    }
  }
  for (const key of ['genericHide', 'elemHide']) {
    if (!isStringArray(data[key], isHost)) errors.push(`${key} must be a host array`);
  }
  return errors;
}

/** Element hiding: the content script, one data file per declared list ruleset, and budgets. */
/** Strict blocking: host files of the expected shape, the warning page, and its manifest entry. */
async function checkStrict(fileMap, dataFiles, manifest, expectedFiles, expectedJsFiles, errors) {
  for (const path of WARNING_PAGE_FILES) {
    expectedFiles.add(path);
    if (path.endsWith('.js')) expectedJsFiles.add(path);
    if (!fileMap.has(path)) errors.push(`Missing warning page file: ${path}`);
  }
  const pageBytes = WARNING_PAGE_FILES.reduce((sum, path) => sum + (fileMap.get(path)?.size || 0), 0);
  if (pageBytes > WARNING_PAGE_MAX_BYTES) errors.push(`Warning page exceeds 8 KiB budget: ${pageBytes} bytes`);
  if (JSON.stringify(manifest.web_accessible_resources) !== JSON.stringify(STRICT_WEB_ACCESSIBLE_RESOURCES)) {
    errors.push(`Strict blocking requires web_accessible_resources to be exactly ${JSON.stringify(STRICT_WEB_ACCESSIBLE_RESOURCES)}`);
  }
  if (dataFiles.length === 0) errors.push('Warning page without strict blocking data');
  let dataBytes = 0;
  for (const file of dataFiles) {
    expectedFiles.add(file.relPath);
    dataBytes += file.size;
    let data;
    try {
      data = JSON.parse(await readFile(file.fullPath, 'utf8'));
    } catch (err) {
      errors.push(`Invalid strict blocking JSON in ${file.relPath}: ${err.message}`);
      continue;
    }
    const hostList = (value) => Array.isArray(value) && value.every((host) => typeof host === 'string' && /^[a-z0-9.-]+$/.test(host));
    if (!data || Object.keys(data).sort().join() !== 'excluded,hosts' || !hostList(data.hosts) || !hostList(data.excluded) || data.hosts.length === 0) {
      errors.push(`${file.relPath}: expected { hosts, excluded } with at least one host`);
    }
  }
  if (dataBytes > STRICT_DATA_MAX_BYTES) errors.push(`Strict blocking data exceeds 1 MiB budget: ${dataBytes} bytes`);
}

async function checkCosmetic(fileMap, dataFiles, manifest, expectedFiles, expectedJsFiles, errors) {
  expectedFiles.add(COSMETIC_SCRIPT);
  expectedJsFiles.add(COSMETIC_SCRIPT);
  const script = fileMap.get(COSMETIC_SCRIPT);
  if (!script) {
    errors.push(`Missing element hiding content script: ${COSMETIC_SCRIPT}`);
  } else if (script.size > COSMETIC_SCRIPT_MAX_BYTES) {
    errors.push(`${COSMETIC_SCRIPT} exceeds 8 KiB budget: ${script.size} bytes`);
  }
  if (dataFiles.length === 0) errors.push('Element hiding content script without element hiding data');
  const rulesets = new Set((manifest.declarative_net_request?.rule_resources ?? []).map((res) => res?.id));
  let dataBytes = 0;
  for (const file of dataFiles) {
    expectedFiles.add(file.relPath);
    dataBytes += file.size;
    const ruleset = COSMETIC_DATA_RE.exec(file.relPath)[1];
    if (!rulesets.has(ruleset)) errors.push(`Element hiding data for an undeclared list ruleset: ${file.relPath}`);
    let data;
    try {
      data = JSON.parse(await readFile(file.fullPath, 'utf8'));
    } catch (err) {
      errors.push(`Invalid element hiding JSON in ${file.relPath}: ${err.message}`);
      continue;
    }
    for (const problem of cosmeticDataErrors(data)) errors.push(`${file.relPath}: ${problem}`);
  }
  if (dataBytes > COSMETIC_DATA_MAX_BYTES) {
    errors.push(`Element hiding data exceeds 3 MiB budget: ${dataBytes} bytes`);
  }
}

/**
 * With `default_locale`, every `_locales/<locale>/messages.json` must parse, have the same
 * message keys as the default locale, and define each `__MSG_key__` the manifest uses.
 */
async function checkLocales(manifest, fileMap, expectedFiles, errors) {
  const defaultLocale = manifest.default_locale;
  if (typeof defaultLocale !== 'string') {
    errors.push('The popup requires manifest.default_locale');
    return;
  }
  const catalogs = new Map();
  for (const [path, file] of fileMap) {
    const match = /^_locales\/([A-Za-z_]+)\/messages\.json$/.exec(path);
    if (!match) continue;
    expectedFiles.add(path);
    try {
      catalogs.set(match[1], JSON.parse(await readFile(file.fullPath, 'utf8')));
    } catch (err) {
      errors.push(`Invalid locale file ${path}: ${err.message}`);
    }
  }
  const base = catalogs.get(defaultLocale);
  if (!base) {
    errors.push(`Missing default locale file: _locales/${defaultLocale}/messages.json`);
    return;
  }
  const keys = Object.keys(base).sort().join();
  for (const [locale, catalog] of catalogs) {
    if (Object.keys(catalog).sort().join() !== keys) {
      errors.push(`Locale ${locale} does not have the same messages as ${defaultLocale}`);
    }
  }
  for (const [, key] of JSON.stringify(manifest).matchAll(/__MSG_(\w+)__/g)) {
    if (!(key in base)) errors.push(`Manifest uses undefined message: ${key}`);
  }
}

function formatReport(distDir, result) {
  const { metrics } = result;
  return [
    `Budget check: ${resolve(distDir)}`,
    `  files: ${metrics.files}`,
    `  bytes: ${metrics.bytes}`,
    `  rules: ${metrics.rules} (block: ${metrics.blockRules}, allow: ${metrics.allowRules})`,
    `  requestDomains: ${metrics.requestDomains}`,
    `  js: ${metrics.jsFiles}, css: ${metrics.cssFiles}, background: ${metrics.backgroundEntries}`,
  ].join('\n');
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
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      'rules-dir': { type: 'string' },
      disable: { type: 'string', multiple: true, default: [] },
    },
  });

  const distArg = positionals[0];
  const targetDir = distArg ? resolve(process.cwd(), distArg) : resolve(repoRoot, 'dist');
  const rulesDir = values['rules-dir']
    ? resolve(process.cwd(), values['rules-dir'])
    : resolve(repoRoot, 'rules');

  const sites = await loadEnabledSites(rulesDir, values.disable);
  const result = await checkBudget(targetDir, { sites });
  console.log(formatReport(targetDir, result));
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`ERROR: ${err}`);
    }
    process.exitCode = 1;
  }
}

if (isEntrypoint(import.meta.url)) {
  await main();
}
