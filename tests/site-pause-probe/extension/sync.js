export const SCRIPT_ID = 'probe-main-cleaner';
export const SUPPORTED_HOST = 'probe.test';
export const SUPPORTED_MATCHES = ['http://probe.test/*', 'https://probe.test/*'];

export function originToExcludeMatch(origin) {
  const url = new URL(origin);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported origin protocol: ${origin}`);
  }
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return `${url.protocol}//${url.hostname}:${port}/*`;
}

export function isSitePauseRule(rule) {
  return (
    rule.priority === 100 &&
    rule.action?.type === 'allowAllRequests' &&
    rule.condition?.resourceTypes?.length === 1 &&
    rule.condition.resourceTypes[0] === 'main_frame' &&
    typeof rule.condition.urlFilter === 'string' &&
    rule.condition.urlFilter.startsWith('|') &&
    rule.condition.urlFilter.endsWith('/')
  );
}

export function extractOriginFromRule(rule) {
  if (!isSitePauseRule(rule)) return null;
  const raw = rule.condition.urlFilter.slice(1, -1);
  try {
    const url = new URL(raw);
    if (url.hostname !== SUPPORTED_HOST) return null;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function siteRuleMatcher(origin) {
  const normalized = new URL(origin).origin;
  return (rule) =>
    isSitePauseRule(rule) && rule.condition.urlFilter === '|' + normalized + '/';
}

export async function getPausedOriginsFromDnr() {
  const rules = await chrome.declarativeNetRequest.getDynamicRules();
  const origins = [];
  for (const rule of rules) {
    const origin = extractOriginFromRule(rule);
    if (origin && !origins.includes(origin)) {
      origins.push(origin);
    }
  }
  origins.sort();
  return origins;
}

export async function syncExcludeMatchesFromDnr() {
  const pausedOrigins = await getPausedOriginsFromDnr();
  const excludeMatches = pausedOrigins.map(originToExcludeMatch).sort();
  const existing = await chrome.scripting.getRegisteredContentScripts({ids: [SCRIPT_ID]});

  const scriptDef = {
    id: SCRIPT_ID,
    js: ['cleaner-main.js'],
    matches: SUPPORTED_MATCHES,
    excludeMatches,
    runAt: 'document_start',
    world: 'MAIN',
    persistAcrossSessions: true,
  };

  if (existing.length > 0) {
    await chrome.scripting.updateContentScripts([scriptDef]);
  } else {
    await chrome.scripting.registerContentScripts([scriptDef]);
  }
  return {pausedOrigins, excludeMatches};
}
