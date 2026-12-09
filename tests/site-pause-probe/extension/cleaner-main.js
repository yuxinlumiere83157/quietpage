(() => {
  if (window.__quietpage_PROBE_CLEANER_INSTALLED__) return;
  window.__quietpage_PROBE_CLEANER_INSTALLED__ = true;

  const originalJson = Response.prototype.json;
  Response.prototype.json = async function patchedJson(...args) {
    const data = await originalJson.apply(this, args);
    if (data && typeof data === 'object' && Array.isArray(data.items)) {
      const cleaned = {
        ...data,
        items: data.items.filter((item) => !item || item.kind !== 'ad'),
        cleanedByMainWorld: true,
      };
      delete cleaned.adBanner;
      return cleaned;
    }
    return data;
  };
})();
