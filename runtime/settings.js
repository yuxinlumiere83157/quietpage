// Settings kept in chrome.storage.local, and how they are applied to Chrome.
//
// The stored settings are the source of truth. applySettings() derives from them:
// - which list rulesets are enabled (declarativeNetRequest.updateEnabledRulesets), and the
//   tracking parameter ruleset;
// - all dynamic rules: one allowAllRequests rule per paused origin, then the custom rules,
//   then one strict blocking rule per enabled list with strict blocking hosts (strict.js);
// - the content script registrations (pause-sync.js): site scripts, and the element hiding
//   script while a list with element hiding rules is on or there are custom hiding rules.
// Chrome resets enabled rulesets to the manifest defaults when the extension is updated,
// so the background worker applies the settings again after every install and update.
import { LISTS, TRACKING_PARAMS } from './lists.js';
import { extractPausedOrigin, syncSiteScripts } from './pause-sync.js';
import { compileCustomRules } from './custom-rules.js';
import { MAX_ALLOWED_SITES, WARNING_PAGE, isValidSite, loadStrictEntries, strictRules } from './strict.js';

export const SETTINGS_KEY = 'settings';
export const SETTINGS_VERSION = 1;
export const EXPORT_FORMAT = 'quietpage-settings';
export const PAUSE_PRIORITY = 100;
export const MAX_PAUSED_ORIGINS = 9999;
export const CUSTOM_RULE_FIRST_ID = MAX_PAUSED_ORIGINS + 1;
const LOCK_NAME = 'site-pause';

export class SettingsError extends Error {}

/** The http(s) origin of a URL or origin string, or null. */
export function toOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

export function pauseRule(id, origin) {
  return {
    id,
    priority: PAUSE_PRIORITY,
    action: { type: 'allowAllRequests' },
    condition: { urlFilter: '|' + origin + '/', resourceTypes: ['main_frame'] },
  };
}

export function defaultSettings(lists = LISTS) {
  return {
    version: SETTINGS_VERSION,
    lists: Object.fromEntries(lists.map(list => [list.ruleset, list.defaultEnabled])),
    pausedOrigins: [],
    customRules: '',
    allowedSites: [],
    removeTrackingParams: true,
  };
}

/** Sites that strict blocking always lets through: valid host names, unique and sorted. */
function sortedSites(values) {
  const sites = new Set();
  for (const value of values) {
    if (!isValidSite(value)) throw new SettingsError(`Not a site: ${value}`);
    sites.add(value);
  }
  if (sites.size > MAX_ALLOWED_SITES) throw new SettingsError(`More than ${MAX_ALLOWED_SITES} allowed sites`);
  return [...sites].sort();
}

function sortedOrigins(values) {
  const origins = new Set();
  for (const value of values) {
    const origin = toOrigin(value);
    if (origin === null || origin !== value) throw new SettingsError(`Not an http(s) origin: ${value}`);
    origins.add(origin);
  }
  if (origins.size > MAX_PAUSED_ORIGINS) throw new SettingsError(`More than ${MAX_PAUSED_ORIGINS} paused sites`);
  return [...origins].sort();
}

/**
 * Checks a settings object (stored or imported) and returns a normalised copy: every list
 * of this build has a boolean (unknown list ids are dropped, missing ones get their default),
 * origins are unique and sorted. Throws SettingsError when the value cannot be used.
 */
export function normalizeSettings(value, lists = LISTS) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SettingsError('Settings must be an object');
  }
  if (value.version !== SETTINGS_VERSION) {
    throw new SettingsError(`Unsupported settings version: ${JSON.stringify(value.version)}`);
  }
  const storedLists = value.lists ?? {};
  if (typeof storedLists !== 'object' || Array.isArray(storedLists)) throw new SettingsError('"lists" must be an object');
  const normalizedLists = {};
  for (const list of lists) {
    const enabled = storedLists[list.ruleset];
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new SettingsError(`"lists.${list.ruleset}" must be true or false`);
    }
    normalizedLists[list.ruleset] = enabled ?? list.defaultEnabled;
  }
  if (!Array.isArray(value.pausedOrigins ?? [])) throw new SettingsError('"pausedOrigins" must be an array');
  if (typeof (value.customRules ?? '') !== 'string') throw new SettingsError('"customRules" must be a string');
  if (!Array.isArray(value.allowedSites ?? [])) throw new SettingsError('"allowedSites" must be an array');
  if (typeof (value.removeTrackingParams ?? true) !== 'boolean') throw new SettingsError('"removeTrackingParams" must be true or false');
  return {
    version: SETTINGS_VERSION,
    lists: normalizedLists,
    pausedOrigins: sortedOrigins(value.pausedOrigins ?? []),
    customRules: value.customRules ?? '',
    allowedSites: sortedSites(value.allowedSites ?? []),
    removeTrackingParams: value.removeTrackingParams ?? true,
  };
}

/**
 * Settings to use given what is stored. Versions before the settings store kept only the
 * per-site pause, as dynamic rules: those paused origins are carried over.
 */
export function migrateSettings(stored, dynamicRules, lists = LISTS) {
  if (stored === undefined || stored === null) {
    const settings = defaultSettings(lists);
    settings.pausedOrigins = sortedOrigins(dynamicRules.map(extractPausedOrigin).filter(Boolean));
    return settings;
  }
  return normalizeSettings(stored, lists);
}

/**
 * Dynamic rules for the settings: pause rules first (ids 1…), then custom rules, then the
 * strict blocking rules for `strictEntries` (the loaded hosts of the enabled strict lists).
 */
export function dynamicRulesFor(settings, strictEntries = [], warningPage = WARNING_PAGE) {
  const pause = settings.pausedOrigins.map((origin, i) => pauseRule(i + 1, origin));
  const custom = compileCustomRules(settings.customRules).rules
    .map((rule, i) => ({ id: CUSTOM_RULE_FIRST_ID + i, ...rule }));
  return [...pause, ...custom, ...strictRules(strictEntries, settings.allowedSites, warningPage)];
}

export function exportSettings(settings, extensionVersion) {
  return { format: EXPORT_FORMAT, extensionVersion, ...settings };
}

/** Parses an exported file. Throws SettingsError with a short reason. */
export function importSettings(text, lists = LISTS) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SettingsError('The file is not valid JSON');
  }
  if (value?.format !== EXPORT_FORMAT) throw new SettingsError('The file is not a Quietpage settings export');
  const { format, extensionVersion, ...settings } = value;
  return normalizeSettings(settings, lists);
}

/** JSON with object keys sorted at every level, to compare rules Chrome may return reordered. */
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

/**
 * The static rulesets that should be enabled or not: the list rulesets (lists used for strict
 * blocking only have none) and the tracking parameter ruleset of builds that have it.
 */
export function rulesetStates(settings, lists = LISTS, trackingParams = TRACKING_PARAMS) {
  const strictOnly = new Set(lists.filter(list => list.strict !== undefined && list.rules === undefined).map(list => list.ruleset));
  const states = Object.entries(settings.lists).filter(([ruleset]) => !strictOnly.has(ruleset));
  if (trackingParams) states.push([trackingParams.ruleset, settings.removeTrackingParams]);
  return states;
}

/** Makes Chrome match the settings. Leaves unchanged parts alone. */
export async function applySettings(settings, api = chrome) {
  const dnr = api.declarativeNetRequest;
  const enabled = new Set(await dnr.getEnabledRulesets());
  const enableRulesetIds = [];
  const disableRulesetIds = [];
  for (const [ruleset, on] of rulesetStates(settings)) {
    if (on && !enabled.has(ruleset)) enableRulesetIds.push(ruleset);
    if (!on && enabled.has(ruleset)) disableRulesetIds.push(ruleset);
  }
  if (enableRulesetIds.length || disableRulesetIds.length) {
    await dnr.updateEnabledRulesets({ enableRulesetIds, disableRulesetIds });
  }

  const existing = await dnr.getDynamicRules();
  const strictEntries = await loadStrictEntries(LISTS, settings, api);
  const desired = dynamicRulesFor(settings, strictEntries, strictEntries.length ? api.runtime.getURL(WARNING_PAGE) : WARNING_PAGE);
  const same = existing.length === desired.length &&
    existing.every((rule, i) => canonical(rule) === canonical(desired[i]));
  if (!same) {
    await dnr.updateDynamicRules({ removeRuleIds: existing.map(rule => rule.id), addRules: desired });
  }

  if (api.scripting) {
    // Builds without element hiding data have no element hiding script.
    const cosmetic = LISTS.some(list => list.cosmetic) &&
      (LISTS.some(list => list.cosmetic && settings.lists[list.ruleset]) ||
        compileCustomRules(settings.customRules).hiding.length > 0);
    await syncSiteScripts(undefined, api, { cosmetic });
  }
}

export async function loadSettings(api = chrome, lists = LISTS) {
  const stored = (await api.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY];
  const settings = migrateSettings(stored, stored ? [] : await api.declarativeNetRequest.getDynamicRules(), lists);
  if (!stored) await api.storage.local.set({ [SETTINGS_KEY]: settings });
  return settings;
}

function withLock(task) {
  return globalThis.navigator?.locks ? navigator.locks.request(LOCK_NAME, task) : task();
}

/** Loads (migrating if needed) and applies the stored settings. */
export function reconcile(api = chrome, lists = LISTS) {
  return withLock(async () => {
    const settings = await loadSettings(api, lists);
    await applySettings(settings, api);
    return settings;
  });
}

/**
 * Changes the settings with `change(copy)`, applies them and stores them. If applying
 * fails, the previous settings are applied again and the error is rethrown (with any
 * error from the rollback appended).
 */
export function updateSettings(change, api = chrome, lists = LISTS) {
  return withLock(async () => {
    const previous = await loadSettings(api, lists);
    const draft = structuredClone(previous);
    const next = normalizeSettings((await change(draft)) ?? draft, lists);
    try {
      await applySettings(next, api);
    } catch (error) {
      const failures = [error.message];
      try {
        await applySettings(previous, api);
      } catch (rollbackError) {
        failures.push(rollbackError.message);
      }
      throw new Error(failures.join(' / '), { cause: error });
    }
    await api.storage.local.set({ [SETTINGS_KEY]: next });
    return next;
  });
}
