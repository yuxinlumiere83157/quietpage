export function inspectShortcutCounts({documents, strings}) {
  const {nodes, layout} = documents[0];
  const tiles = new Map();
  for (let i = 0; i < layout.nodeIndex.length; i++) {
    const [, y, width, height] = layout.bounds[i];
    if (!width || !height || y < 0 || y > 800) continue;
    let node = layout.nodeIndex[i];
    while (node >= 0 && strings[nodes.nodeName[node]].toLowerCase() !== 'me-stripe-tile') {
      node = nodes.parentIndex[node];
    }
    if (node < 0) continue;
    if (!tiles.has(node)) tiles.set(node, []);
    const text = strings[layout.text[i]];
    if (text) tiles.get(node).push(text.trim());
  }
  const labels = [...tiles.values()].map((parts) => parts.join(' '));
  return {
    tiles: labels.length,
    sponsored: labels.filter((t) => /Sponsored/i.test(t)).length,
    outlook: labels.some((t) => /Outlook/i.test(t)),
    store: labels.some((t) => /Microsoft Store/i.test(t)),
  };
}

export const INSPECT_FEED_EXPR = `(() => {
  const ep = document.querySelector('entry-point');
  const wvf = ep?.shadowRoot?.querySelector('waterfall-view-feed');
  const sc = wvf?.shadowRoot?.querySelector('cs-super-container');
  const layouts = sc?.shadowRoot ? [...sc.shadowRoot.querySelectorAll('cs-responsive-feed-layout')] : [];
  let totalCards = 0;
  let matchedInDom = 0;
  let matchedVisible = 0;
  let matchedHidden = 0;
  let normalVisible = 0;
  let normalHidden = 0;
  let singleSignalAdOnly = 0;
  let singleSignalLabelOnly = 0;
  const matchedSamples = [];

  function isVisible(el) {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0 || el.hidden) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  for (const layout of layouts) {
    if (!layout.shadowRoot) continue;
    const cards = [...layout.shadowRoot.querySelectorAll('cs-responsive-card')];
    for (const card of cards) {
      totalCards += 1;
      const hasAd = card.hasAttribute('ad');
      const hasLabel = Boolean(card.shadowRoot?.querySelector('a.ad-label[data-native-label]'));
      const vis = isVisible(card);
      if (hasAd && hasLabel) {
        matchedInDom += 1;
        if (vis) matchedVisible += 1;
        else matchedHidden += 1;
        if (matchedSamples.length < 4) {
          matchedSamples.push({
            layoutId: layout.id,
            id: card.id,
            visible: vis,
            display: getComputedStyle(card).display,
            gridArea: card.style.gridArea || null,
            adjacentNormalVisible: cards.filter((c) => !c.hasAttribute('ad') && isVisible(c)).length,
          });
        }
      } else {
        if (hasAd) singleSignalAdOnly += 1;
        if (hasLabel) singleSignalLabelOnly += 1;
        if (vis) normalVisible += 1;
        else normalHidden += 1;
      }
    }
  }

  const stats = window[Symbol.for('quietpage.shadowFilterStats')] || null;
  return {
    layoutCount: layouts.length,
    totalCards,
    matchedInDom,
    matchedVisible,
    matchedHidden,
    normalVisible,
    normalHidden,
    singleSignalAdOnly,
    singleSignalLabelOnly,
    matchedSamples,
    filterActive: Boolean(stats),
    filterStats: stats ? {...stats, observedScopesCount: stats.observedScopes?.length || 0} : null,
  };
})()`;
