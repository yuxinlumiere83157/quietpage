// Strict blocking: top-level navigations to hosts in a strict blocking list open the warning
// page (blocked.html) instead.
//
// The hosts of each list are a data file built by the compiler (strict/<ruleset>.json, see
// crates/domain-compiler/src/strict.rs). Static rules cannot redirect to the warning page with
// the blocked address attached, because the extension's own URL is only known at run time, so
// every enabled list becomes one dynamic rule:
//   main_frame requests to its hosts -> blocked.html?list=<ruleset>#<blocked URL>
// Sites the user always allows are excluded from these rules. "Continue once" adds a session
// rule that allows the host in one tab; session rules end with the browser session, and the
// rules of a closed tab are removed. Pausing a site takes precedence over all of this.

export const WARNING_PAGE = 'blocked.html';
/** Dynamic rule ids of the strict blocking rules, after the pause and custom rules. */
export const STRICT_RULE_FIRST_ID = 20000;
export const STRICT_PRIORITY = 2;
/** Above STRICT_PRIORITY, below the pause rules. */
export const ALLOW_ONCE_PRIORITY = 4;
export const MAX_ALLOWED_SITES = 1000;

/** Hosts as the compiler validates them: two or more labels of a-z, 0-9 and inner `-` (IPv4 addresses included). */
export function isValidSite(host) {
  if (typeof host !== 'string' || !host.includes('.') || host.length > 253) return false;
  return host.split('.').every(label =>
    label.length > 0 && label.length <= 63 && /^[a-z0-9-]+$/.test(label) &&
    !label.startsWith('-') && !label.endsWith('-'));
}

/** The site of an http(s) URL (its host name), or null. */
export function siteOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return isValidSite(parsed.hostname) ? parsed.hostname : null;
  } catch {
    return null;
  }
}

/**
 * Dynamic rules for the enabled strict lists. `entries` are `{ruleset, hosts, excluded}` in
 * list order; `allowedSites` are excluded from every rule; `pageUrl` is the warning page URL.
 */
export function strictRules(entries, allowedSites, pageUrl) {
  return entries.filter(entry => entry.hosts.length > 0).map((entry, i) => {
    const excluded = [...new Set([...entry.excluded, ...allowedSites])].sort();
    return {
      id: STRICT_RULE_FIRST_ID + i,
      priority: STRICT_PRIORITY,
      action: {
        type: 'redirect',
        redirect: { regexSubstitution: `${pageUrl}?list=${encodeURIComponent(entry.ruleset)}#\\0` },
      },
      condition: {
        regexFilter: '^.+$',
        requestDomains: entry.hosts,
        ...(excluded.length ? { excludedRequestDomains: excluded } : {}),
        resourceTypes: ['main_frame'],
      },
    };
  });
}

const cache = new Map();

/** Loads the host data of the enabled lists that have strict blocking hosts. */
export async function loadStrictEntries(lists, settings, api = chrome) {
  const entries = [];
  for (const list of lists) {
    if (!list.strict || !settings.lists[list.ruleset]) continue;
    if (!cache.has(list.strict)) {
      const response = await fetch(api.runtime.getURL(list.strict));
      if (!response.ok) throw new Error(`Cannot read ${list.strict}`);
      cache.set(list.strict, await response.json());
    }
    const { hosts, excluded } = cache.get(list.strict);
    entries.push({ ruleset: list.ruleset, hosts, excluded });
  }
  return entries;
}

/** The session rule that lets `site` load in tab `tabId`. */
export function allowOnceRule(id, tabId, site) {
  return {
    id,
    priority: ALLOW_ONCE_PRIORITY,
    action: { type: 'allow' },
    condition: { requestDomains: [site], resourceTypes: ['main_frame'], tabIds: [tabId] },
  };
}

/** Lets `site` load in tab `tabId` until the tab is closed or the browser session ends. */
export async function allowOnce(tabId, site, api = chrome) {
  const dnr = api.declarativeNetRequest;
  const existing = await dnr.getSessionRules();
  if (existing.some(rule => rule.condition.tabIds?.includes(tabId) && rule.condition.requestDomains?.includes(site))) return;
  const id = existing.reduce((max, rule) => Math.max(max, rule.id), 0) + 1;
  await dnr.updateSessionRules({ addRules: [allowOnceRule(id, tabId, site)] });
}

/** Removes the "continue once" rules of a closed tab. */
export async function forgetTab(tabId, api = chrome) {
  const dnr = api.declarativeNetRequest;
  const removeRuleIds = (await dnr.getSessionRules())
    .filter(rule => rule.condition.tabIds?.includes(tabId))
    .map(rule => rule.id);
  if (removeRuleIds.length) await dnr.updateSessionRules({ removeRuleIds });
}
