// SITE and CLEANER are inserted by the offline compiler. Only this document's JSON reader is wrapped.
(() => {
  /* CLEANER */
  /* SHADOW_CARD_FILTER */
  const site = SITE;
  const jsonRules = Array.isArray(site.jsonRules) ? site.jsonRules : [];
  if (Array.isArray(site.shadowCardFilters) && site.shadowCardFilters.length > 0) {
    installShadowCardFilters(site.shadowCardFilters);
  }
  if (jsonRules.length === 0) return;

  const sameOriginRules = new Map();
  const crossOriginRules = new Map();
  for (const entry of jsonRules) {
    const rule = {
      path: entry.arrayPath,
      field: entry.field,
      equals: entry.equals,
    };
    const map = entry.origin ? crossOriginRules : sameOriginRules;
    const key = entry.origin ? entry.origin + entry.path : entry.path;
    const list = map.get(key);
    if (list) {
      list.push(rule);
    } else {
      map.set(key, [rule]);
    }
  }

  function matchRules(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null;
    if (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://')) return null;
    const schemeEnd = rawUrl.indexOf('://');
    const pathStart = rawUrl.indexOf('/', schemeEnd + 3);
    if (pathStart === -1) return null;
    const reqOrigin = rawUrl.slice(0, pathStart);
    const rest = rawUrl.slice(pathStart);
    let end = rest.length;
    const queryIndex = rest.indexOf('?');
    if (queryIndex !== -1 && queryIndex < end) end = queryIndex;
    const hashIndex = rest.indexOf('#');
    if (hashIndex !== -1 && hashIndex < end) end = hashIndex;
    const reqPath = rest.slice(0, end);

    const same = reqOrigin === location.origin ? sameOriginRules.get(reqPath) : undefined;
    const cross = crossOriginRules.get(reqOrigin + reqPath);
    if (same && cross) return [...same, ...cross];
    return same ?? cross ?? null;
  }

  const descriptor = Object.getOwnPropertyDescriptor(Response.prototype, 'json');
  if (!descriptor || typeof descriptor.value !== 'function') return;
  const apply = Reflect.apply;
  const wrapped = new Proxy(descriptor.value, {
    apply(target, thisArg, argArray) {
      const result = apply(target, thisArg, argArray);
      let rawUrl;
      try {
        rawUrl = thisArg?.url;
      } catch {
        return result;
      }
      const matched = matchRules(rawUrl);
      if (!matched) return result;
      return result.then((data) => {
        let current = data;
        for (let i = 0; i < matched.length; i += 1) {
          try {
            current = cleanJson(current, matched[i]);
          } catch {
            return data;
          }
        }
        return current;
      });
    },
  });
  Object.defineProperty(Response.prototype, 'json', {
    ...descriptor,
    value: wrapped,
  });
})();
