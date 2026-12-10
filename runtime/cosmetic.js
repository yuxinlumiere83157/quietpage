// Element hiding in the background worker.
//
// The content script (cosmetic-content.js) runs in every http(s) frame and sends the ids and
// class names it finds, in batches. For each batch this module picks the selectors of the
// enabled lists that can match, minus the exceptions for the frame's host, and injects them
// with scripting.insertCSS as user styles, one rule per selector. The first batch also gets
// the user's custom element hiding rules for the host, whether or not a list is on. Nothing
// is injected when the tab's site is paused. The data is the compiler output (dist/cosmetic/<ruleset>.json); see
// CosmeticRules::hidden_on in crates/domain-compiler/src/cosmetic.rs for the same lookup.
import { LISTS } from './lists.js';
import { SETTINGS_KEY, defaultSettings, normalizeSettings, toOrigin, updateSettings } from './settings.js';
import { compileCustomRules } from './custom-rules.js';

export const MESSAGE_TYPE = 'cosmetic';
/** Message of the element picker (picker.js): save `selector` as a rule for the page's site. */
export const PICKER_SAVE_TYPE = 'picker-save';
const HIDE_DECLARATION = '{display:none!important}';

/** Own property of a parsed JSON object, never one inherited from Object.prototype. */
function own(object, key) {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/** The host and its parents, top-level label first: `a.b.test` → `test`, `b.test`, `a.b.test`. */
export function hostLevels(host) {
  const labels = host.split('.');
  return labels.map((_, i) => labels.slice(labels.length - 1 - i).join('.'));
}

/**
 * Second-level labels under which country code domains commonly register names (`co.uk`,
 * `com.au`): a wildcard site `name.*` matches `name` followed by one label, or by two labels
 * when the first of them is in this set. Must equal WILDCARD_SUFFIX_LABELS in the compiler
 * (crates/domain-compiler/src/cosmetic.rs).
 */
export const WILDCARD_SUFFIX_LABELS = [
  'ac', 'co', 'com', 'edu', 'go', 'gob', 'gov', 'ltd', 'me', 'mil', 'ne', 'net', 'nic', 'or',
  'org', 'plc', 'sch',
];

/**
 * The site keys that match one host level, most specific first: the level, then `name.*` for a
 * one-label suffix, then `name.*` for a two-label suffix. Same as `level_keys` in the compiler.
 */
export function levelKeys(level) {
  const labels = level.split('.');
  const n = labels.length;
  const keys = [level];
  if (n >= 2) keys.push(labels.slice(0, n - 1).join('.') + '.*');
  if (n >= 3 && WILDCARD_SUFFIX_LABELS.includes(labels[n - 2])) keys.push(labels.slice(0, n - 2).join('.') + '.*');
  return keys;
}

/**
 * What one list does on a host: `null` when it hides nothing there (`$elemhide`), else the
 * site selectors and the filters for its generic selectors.
 */
export function siteContext(data, host) {
  const levels = hostLevels(host);
  if (levels.some(level => data.elemHide.includes(level))) return null;
  const hidden = new Set();
  const genericExcluded = new Set();
  const allowed = new Set();
  // From the top-level label down to the host; within a level, `name.*` before the level itself.
  for (const key of levels.flatMap(level => levelKeys(level).reverse())) {
    const rules = own(data.sites, key);
    if (!rules) continue;
    for (const css of rules.exclude ?? []) hidden.delete(css);
    for (const css of rules.hide ?? []) hidden.add(css);
    for (const css of rules.genericExclude ?? []) genericExcluded.add(css);
    for (const css of rules.allow ?? []) allowed.add(css);
  }
  for (const css of allowed) hidden.delete(css);
  return {
    site: [...hidden],
    generic: !levels.some(level => data.genericHide.includes(level)),
    skip: css => allowed.has(css) || genericExcluded.has(css),
  };
}

/** Generic selectors of one list for the given ids and class names (lower-cased). */
export function genericSelectors(data, context, ids, classes, first) {
  if (!context?.generic) return [];
  const result = [];
  const add = selectors => {
    for (const css of selectors ?? []) if (!context.skip(css)) result.push(css);
  };
  if (first) add(data.generic.other);
  for (const id of ids) add(own(data.generic.ids, id));
  for (const name of classes) add(own(data.generic.classes, name));
  return result;
}

/**
 * Selectors of the custom element hiding rules (compileCustomRules().hiding) for a host. A
 * rule applies when its most specific matching level is a listed site rather than an
 * exclusion; a rule without sites applies everywhere except its exclusions. Same as
 * DomainList::applies_to in the compiler.
 */
export function customSelectors(hiding, host) {
  const levels = hostLevels(host).reverse();
  const applies = rule => {
    for (const level of levels) {
      if (rule.exclude.includes(level)) return false;
      if (levelKeys(level).some(key => rule.include.includes(key))) return true;
    }
    return rule.include.length === 0;
  };
  return hiding.filter(applies).flatMap(rule => rule.selectors);
}

/** One rule per selector, so that a selector Chrome rejects drops only its own rule. */
export function hidingCss(selectors) {
  return [...new Set(selectors)].sort().map(css => css + HIDE_DECLARATION).join('\n');
}

function tokens(value) {
  return Array.isArray(value) ? value.filter(token => typeof token === 'string' && token.length <= 256) : [];
}

/** Rule data per list, loaded once per worker lifetime. */
const dataCache = new Map();
function loadData(path, api) {
  let promise = dataCache.get(path);
  if (!promise) {
    promise = fetch(api.runtime.getURL(path)).then(response => response.json());
    promise.catch(() => dataCache.delete(path));
    dataCache.set(path, promise);
  }
  return promise;
}

let settingsPromise;
function currentSettings(api, lists) {
  settingsPromise ??= api.storage.local.get(SETTINGS_KEY).then(stored => {
    const value = stored[SETTINGS_KEY];
    return value ? normalizeSettings(value, lists) : defaultSettings(lists);
  });
  settingsPromise.catch(() => { settingsPromise = undefined; });
  return settingsPromise;
}

/** Drops the cached settings; the background worker calls this when they change. */
export function forgetSettings() {
  settingsPromise = undefined;
}

/** The custom element hiding rules of the stored text, converted once per change. */
let customHiding = { text: '', hiding: [] };
function customHidingRules(text) {
  if (customHiding.text !== text) customHiding = { text, hiding: compileCustomRules(text).hiding };
  return customHiding.hiding;
}

function frameTarget(sender) {
  return { tabId: sender.tab.id, ...(sender.documentId ? { documentIds: [sender.documentId] } : { frameIds: [sender.frameId] }) };
}

/**
 * Handles one message from the content script. Resolves to `{ active }`: false tells the
 * content script to stop sending, because no generic rule can apply in its frame.
 */
export async function handleCosmeticMessage(message, sender, api = chrome, lists = LISTS) {
  const tabId = sender.tab?.id;
  const frameHost = toOrigin(sender.url ?? '') && new URL(sender.url).hostname;
  const topOrigin = toOrigin((sender.frameId === 0 ? sender.url : sender.tab?.url) ?? '');
  if (tabId === undefined || !frameHost || !topOrigin) return { active: false };

  const settings = await currentSettings(api, lists);
  if (settings.pausedOrigins.includes(topOrigin)) return { active: false };
  const enabled = lists.filter(list => list.cosmetic && settings.lists[list.ruleset]);

  const first = message.first === true;
  const ids = tokens(message.ids);
  const classes = tokens(message.classes);
  // Custom rules apply whichever lists are on.
  const selectors = first ? customSelectors(customHidingRules(settings.customRules), frameHost) : [];
  let active = false;
  for (const list of enabled) {
    const data = await loadData(list.cosmetic, api);
    const context = siteContext(data, frameHost);
    if (first && context) selectors.push(...context.site);
    selectors.push(...genericSelectors(data, context, ids, classes, first));
    active ||= Boolean(context?.generic);
  }
  if (selectors.length > 0) {
    try {
      await api.scripting.insertCSS({ target: frameTarget(sender), css: hidingCss(selectors), origin: 'USER' });
    } catch {
      // The document went away (navigation, closed tab) while the message was handled.
      return { active: false };
    }
  }
  return { active };
}

/** The site a picked rule is saved for: the page's host name without a leading `www.`. */
export function pickerSite(url) {
  return new URL(url).hostname.replace(/^www\.(?=.+\..)/, '');
}

/** Appends a line to the custom rules text unless it is already there. */
export function appendRule(text, rule) {
  const lines = text.split(/\r?\n/);
  if (lines.some(line => line.trim() === rule)) return text;
  return text === '' || text.endsWith('\n') ? text + rule + '\n' : text + '\n' + rule + '\n';
}

/**
 * Saves the selector the element picker sends from a top-level page as `site##selector` in
 * the custom rules and applies it to the page at once (unless the site is paused). Resolves
 * to `{ ok: true, rule }` or `{ ok: false, error }` with a reason for the user.
 */
export async function handlePickerSave(message, sender, api = chrome, lists = LISTS) {
  const reason = (code, detail = '') => ({ ok: false, error: api.i18n?.getMessage('ruleError_' + code, [detail]) || code });
  const origin = toOrigin(sender.url ?? '');
  if (sender.tab?.id === undefined || sender.frameId !== 0 || !origin) return reason('malformed');
  const rule = `${pickerSite(sender.url)}##${String(message.selector ?? '').trim()}`;
  const { hiding, errors } = compileCustomRules(rule);
  if (errors.length || hiding.length !== 1) return reason(errors[0]?.code ?? 'malformed', errors[0]?.detail);
  const settings = await updateSettings(draft => { draft.customRules = appendRule(draft.customRules, rule); }, api, lists);
  forgetSettings();
  if (!settings.pausedOrigins.includes(origin)) {
    try {
      await api.scripting.insertCSS({ target: frameTarget(sender), css: hidingCss(hiding[0].selectors), origin: 'USER' });
    } catch {
      // The page went away; the rule applies from its next load.
    }
  }
  return { ok: true, rule };
}
