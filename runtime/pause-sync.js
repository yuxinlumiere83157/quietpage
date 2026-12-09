export const SITES = /* SITES */ [];

/** The element hiding content script (runtime/cosmetic-content.js), on every http(s) page. */
export const COSMETIC_SCRIPT = Object.freeze({
  id: 'cosmetic',
  js: ['cosmetic-content.js'],
  matches: ['http://*/*', 'https://*/*'],
});

export function originToExcludeMatch(origin) {
  const url = new URL(origin);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Unsupported origin protocol: ' + origin);
  }
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return `${url.protocol}//${url.hostname}:${port}/*`;
}

export function isSitePauseRule(rule) {
  return (
    rule?.priority === 100 &&
    rule.action?.type === 'allowAllRequests' &&
    rule.condition?.resourceTypes?.length === 1 &&
    rule.condition.resourceTypes[0] === 'main_frame' &&
    typeof rule.condition.urlFilter === 'string' &&
    rule.condition.urlFilter.startsWith('|') &&
    rule.condition.urlFilter.endsWith('/')
  );
}

export function extractPausedOrigin(rule) {
  if (!isSitePauseRule(rule)) return null;
  const raw = rule.condition.urlFilter.slice(1, -1);
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin === raw ? url.origin : null;
  } catch {
    return null;
  }
}

export function getExcludeMatchesForSite(siteOrigin, pausedOrigins) {
  const siteUrl = new URL(siteOrigin);
  const excludes = new Set();
  for (const origin of pausedOrigins) {
    let url;
    try {
      url = new URL(origin);
    } catch {
      continue;
    }
    if (url.protocol !== siteUrl.protocol || url.hostname !== siteUrl.hostname) continue;
    if (siteUrl.port && url.port !== siteUrl.port) continue;
    excludes.add(originToExcludeMatch(url.origin));
  }
  return [...excludes].sort();
}

/**
 * Content script registrations for the site scripts and, with `cosmetic`, the element hiding
 * script. Paused origins are excluded from all of them.
 */
export function buildScriptDefinitions(sites, pausedOrigins, { cosmetic = false } = {}) {
  const defs = [];
  if (cosmetic) {
    defs.push({
      ...COSMETIC_SCRIPT,
      excludeMatches: [...new Set(pausedOrigins.map(originToExcludeMatch))].sort(),
      allFrames: true,
      runAt: 'document_start',
      persistAcrossSessions: true,
    });
  }
  for (const site of sites) {
    const matches = [site.origin + '/*'];
    const excludeMatches = getExcludeMatchesForSite(site.origin, pausedOrigins);
    if (site.js) {
      defs.push({
        id: site.id + ':js',
        js: [site.js],
        matches,
        excludeMatches,
        allFrames: true,
        runAt: 'document_start',
        world: 'MAIN',
        persistAcrossSessions: true,
      });
    }
    if (site.css) {
      defs.push({
        id: site.id + ':css',
        css: [site.css],
        matches,
        excludeMatches,
        allFrames: true,
        runAt: 'document_start',
        persistAcrossSessions: true,
      });
    }
  }
  return defs;
}

export async function syncSiteScripts(sites = SITES, api = chrome, { cosmetic = false } = {}) {
  const rules = await api.declarativeNetRequest.getDynamicRules();
  const pausedSet = new Set();
  for (const rule of rules) {
    const origin = extractPausedOrigin(rule);
    if (origin) pausedSet.add(origin);
  }
  const pausedOrigins = [...pausedSet].sort();
  const desired = buildScriptDefinitions(sites, pausedOrigins, { cosmetic });
  const desiredIds = new Set(desired.map((def) => def.id));

  const existing = await api.scripting.getRegisteredContentScripts();
  const existingIds = new Set(existing.map((script) => script.id));
  const staleIds = existing.map((script) => script.id).filter((id) => !desiredIds.has(id));
  const toUpdate = [];
  const toRegister = [];
  for (const def of desired) {
    if (existingIds.has(def.id)) {
      toUpdate.push(def);
    } else {
      toRegister.push(def);
    }
  }

  if (staleIds.length > 0) {
    await api.scripting.unregisterContentScripts({ ids: staleIds });
  }
  if (toUpdate.length > 0) {
    await api.scripting.updateContentScripts(toUpdate);
  }
  if (toRegister.length > 0) {
    await api.scripting.registerContentScripts(toRegister);
  }
  return { pausedOrigins, registered: desired.map((def) => def.id), removed: staleIds };
}
