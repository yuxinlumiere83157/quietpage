import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

export const REAL_DOM_FIXTURE_PATH = fileURLToPath(
  new URL('../fixtures/sites/msn-feed/dom-fixture.html', import.meta.url),
);

const LAYOUT_SHADOW_STYLE = `<style>
  :host {
    display: grid;
    grid-template-columns: repeat(3, 300px);
    grid-auto-rows: 304px;
    gap: 16px;
    width: 932px;
    grid-template-areas:
      "slot0 slot1 slot2"
      "slot3 slot4 slot6";
  }
  cs-responsive-card {
    display: block;
    width: 300px;
    height: 304px;
    background: #1f1f1f;
    color: #fff;
    border-radius: 8px;
    overflow: hidden;
    box-sizing: border-box;
  }
</style>`;

const EXTRA_COUNTEREXAMPLE_CARDS_HTML = `
  <!-- Counterexample: normal news card whose title contains the word "Sponsored" -->
  <cs-responsive-card id="ce-sponsored-title" media-type="article" size="1u" style="grid-area:slot2;" role="article">
    <template shadowrootmode="open">
      <div class="root"><div class="content-card-container"><div class="body"><div class="text">
        <a class="heading" id="heading" href="https://www.msn.com/en-nz/news/tech/sponsored-labels">Why Sponsored Content Labels Matter in Digital News</a>
      </div></div></div></div>
    </template>
  </cs-responsive-card>

  <!-- Counterexample: single signal only (host has [ad], shadowRoot has no a.ad-label[data-native-label]) -->
  <cs-responsive-card id="ce-only-ad-attr" ad="" media-type="image" size="1u" style="grid-area:slot3;" role="article">
    <template shadowrootmode="open">
      <div class="root"><div class="content-card-container"><div class="body"><div class="text">
        <a class="heading" id="heading" href="https://www.msn.com/en-nz/news/other/single-signal-host-only">Single-signal counterexample: host [ad] only</a>
      </div></div></div></div>
    </template>
  </cs-responsive-card>

  <!-- Counterexample: single signal only (no [ad] on host, shadowRoot has a.ad-label[data-native-label]) -->
  <cs-responsive-card id="ce-only-native-label" media-type="image" size="1u" style="grid-area:slot4;" role="article">
    <template shadowrootmode="open">
      <div class="root"><div class="content-card-container"><div class="body"><div class="text">
        <a class="heading" id="heading" href="https://www.msn.com/en-nz/news/other/single-signal-shadow-only">Single-signal counterexample: shadow label only</a>
      </div><div class="action-row">
        <a data-native-label="" class="ad-label" href="https://example.test/label-only">Sponsored</a>
      </div></div></div></div>
    </template>
  </cs-responsive-card>
`;

/**
 * Loads the captured verbatim Declarative Shadow DOM fixture (dom-fixture.html) and wraps it
 * in a zero-filter replay document with 300x304 CSS Grid layout, single-signal counterexamples,
 * dynamic scroll-append bands (using live attachShadow), bidirectional node recycling,
 * grid geometry inspection, and observer stats inspection.
 */
export async function renderRealDomReplayHtml(fixturePath = REAL_DOM_FIXTURE_PATH) {
  const rawFixture = await readFile(fixturePath, 'utf8');
  const layoutMarker = '<cs-responsive-feed-layout id="1" rendering="">\n                        <template shadowrootmode="open">';
  const markerIdx = rawFixture.indexOf(layoutMarker);
  if (markerIdx === -1) {
    throw new Error(`Expected layout shadow template marker not found in ${fixturePath}`);
  }
  const insertAt = markerIdx + layoutMarker.length;
  const enrichedFixture =
    rawFixture.slice(0, insertAt) +
    '\n' +
    LAYOUT_SHADOW_STYLE +
    '\n' +
    EXTRA_COUNTEREXAMPLE_CARDS_HTML +
    rawFixture.slice(insertAt);

  return `<!doctype html>
<html lang="en-nz">
<head>
  <meta charset="utf-8">
  <title>MSN Real DOM Fixture Replay</title>
  <style>
    body { margin: 0; padding: 16px; background: #111; color: #eee; font-family: system-ui, sans-serif; }
  </style>
</head>
<body>
${enrichedFixture}
<script>
(() => {
  const registeredCards = new Map();
  let scrollBatchIndex = 0;

  function getLayout1() {
    const ep = document.querySelector('entry-point');
    const wvf = ep?.shadowRoot?.querySelector('waterfall-view-feed');
    const sc = wvf?.shadowRoot?.querySelector('cs-super-container');
    const layout1 = sc?.shadowRoot?.querySelector('cs-responsive-feed-layout[id="1"]');
    return {ep, wvf, sc, layout1};
  }

  function registerExistingCards() {
    const {sc} = getLayout1();
    if (!sc?.shadowRoot) return;
    for (const layout of sc.shadowRoot.querySelectorAll('cs-responsive-feed-layout')) {
      if (!layout.shadowRoot) continue;
      for (const card of layout.shadowRoot.querySelectorAll('cs-responsive-card')) {
        if (!registeredCards.has(card.id)) registeredCards.set(card.id, card);
      }
    }
  }
  registerExistingCards();

  function isCardVisible(card) {
    if (!card || !card.isConnected) return false;
    const style = getComputedStyle(card);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0 || card.hidden) {
      return false;
    }
    const rect = card.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function verifyFiveShadowLayers() {
    const {ep, wvf, sc, layout1} = getLayout1();
    const cardA = layout1?.shadowRoot?.querySelector('cs-responsive-card#nativead-river-3');
    const cardB = layout1?.shadowRoot?.querySelector('cs-responsive-card#nativead-river-4');
    const videoCard = layout1?.shadowRoot?.querySelector('cs-responsive-card#AA29nEUY');
    const labelA = cardA?.shadowRoot?.querySelector('a.ad-label[data-native-label]');
    const labelB = cardB?.shadowRoot?.querySelector('a.ad-label[data-native-label]');
    const ownerFromLabelA = labelA?.getRootNode?.()?.host || null;
    const ownerFromLabelB = labelB?.getRootNode?.()?.host || null;
    const videoRect = videoCard ? videoCard.getBoundingClientRect() : {width: 0, height: 0};

    const layers = [
      Boolean(ep?.shadowRoot && ep.shadowRoot.mode === 'open'),
      Boolean(wvf?.shadowRoot && wvf.shadowRoot.mode === 'open'),
      Boolean(sc?.shadowRoot && sc.shadowRoot.mode === 'open'),
      Boolean(layout1?.shadowRoot && layout1.shadowRoot.mode === 'open'),
      Boolean(cardA?.shadowRoot && cardA.shadowRoot.mode === 'open'),
    ];
    return {
      openShadowCount: layers.filter(Boolean).length,
      allFiveOpen: layers.every(Boolean),
      labelAFound: Boolean(labelA),
      labelBFound: Boolean(labelB),
      ownerFromLabelAId: ownerFromLabelA?.id || null,
      ownerFromLabelBId: ownerFromLabelB?.id || null,
      videoCardId: videoCard?.id || null,
      videoCardWidth: Math.round(videoRect.width),
      videoCardHeight: Math.round(videoRect.height),
    };
  }

  function inspectAll() {
    registerExistingCards();
    const {sc} = getLayout1();
    const out = {};
    if (!sc?.shadowRoot) return out;
    for (const layout of sc.shadowRoot.querySelectorAll('cs-responsive-feed-layout')) {
      if (!layout.shadowRoot) continue;
      for (const card of layout.shadowRoot.querySelectorAll('cs-responsive-card')) {
        const rect = card.getBoundingClientRect();
        out[card.id] = {
          id: card.id,
          layoutId: layout.id,
          visible: isCardVisible(card),
          display: getComputedStyle(card).display,
          hasAdAttr: card.hasAttribute('ad'),
          hasNativeLabel: Boolean(card.shadowRoot?.querySelector('a.ad-label[data-native-label]')),
          sameRegisteredNode: card === registeredCards.get(card.id),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          x: Math.round(rect.x),
          y: Math.round(rect.y),
        };
      }
    }
    return out;
  }

  function createDynamicCard({id, hasAd, hasLabel, title, slot}) {
    const card = document.createElement('cs-responsive-card');
    card.id = id;
    card.setAttribute('size', '1u');
    card.setAttribute('role', 'article');
    card.style.gridArea = slot;
    if (hasAd) {
      card.setAttribute('ad', '');
      card.setAttribute('hide-card-actions', '');
    }
    const sr = card.attachShadow({mode: 'open'});
    sr.innerHTML =
      '<div class="root"><div class="content-card-container"><div class="body"><div class="text">' +
      '<a class="heading" id="heading" href="https://example.test/' + id + '">' + title + '</a>' +
      '</div>' +
      (hasLabel
        ? '<div class="action-row"><a data-native-label="" class="ad-label" href="https://example.test/ad">Sponsored</a></div>'
        : '') +
      '</div></div></div>';
    registeredCards.set(id, card);
    return card;
  }

  function appendScrollBatches(count = 1) {
    const {sc} = getLayout1();
    const t0 = performance.now();
    const createdIds = [];
    for (let i = 0; i < count; i += 1) {
      scrollBatchIndex += 1;
      const b = scrollBatchIndex;
      const layout = document.createElement('cs-responsive-feed-layout');
      layout.id = 'scroll-' + b;
      const sr = layout.attachShadow({mode: 'open'});
      sr.innerHTML =
        '<style>:host{display:grid;grid-template-columns:repeat(3,300px);grid-auto-rows:304px;gap:16px;margin-top:16px;width:932px;grid-template-areas:"s0 s1 s2" "s3 s4 s5";}cs-responsive-card{display:block;width:300px;height:304px;background:#1f1f1f;color:#fff;}</style>';
      const specs = [
        {id: 'scroll-' + b + '-promoted', hasAd: true, hasLabel: true, title: 'Scroll Promoted Deal ' + b, slot: 's0'},
        {id: 'scroll-' + b + '-normal', hasAd: false, hasLabel: false, title: 'Scroll Normal News ' + b, slot: 's1'},
        {id: 'scroll-' + b + '-only-ad', hasAd: true, hasLabel: false, title: 'Scroll Single Signal Ad Attr ' + b, slot: 's2'},
        {id: 'scroll-' + b + '-sponsored-title', hasAd: false, hasLabel: false, title: 'Sponsored Policy Debate ' + b, slot: 's3'},
      ];
      for (const spec of specs) {
        sr.appendChild(createDynamicCard(spec));
        createdIds.push(spec.id);
      }
      sc.shadowRoot.appendChild(layout);
    }
    const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
    return {batches: count, createdIds, elapsedMs};
  }

  function recyclePromotedToNormal() {
    const card = registeredCards.get('nativead-river-4');
    if (!card) throw new Error('nativead-river-4 not found');
    card.removeAttribute('ad');
    card.removeAttribute('hide-card-actions');
    card.shadowRoot.innerHTML =
      '<div class="root"><div class="content-card-container"><div class="body"><div class="text">' +
      '<a class="heading" id="heading" href="https://www.msn.com/en-nz/news/recycled-normal">Recycled Normal Article</a>' +
      '</div></div></div></div>';
    return {cardId: card.id, sameNode: card === registeredCards.get('nativead-river-4')};
  }

  function recycleNormalToPromoted() {
    const card = registeredCards.get('ce-sponsored-title');
    if (!card) throw new Error('ce-sponsored-title not found');
    card.setAttribute('ad', '');
    card.setAttribute('hide-card-actions', '');
    card.shadowRoot.innerHTML =
      '<div class="root"><div class="content-card-container"><div class="body"><div class="text">' +
      '<a class="heading" id="heading" href="https://example.test/recycled-ad">Recycled Promoted Offer</a>' +
      '</div><div class="action-row"><a data-native-label="" class="ad-label" href="https://example.test/recycled-ad">Sponsored</a></div>' +
      '</div></div></div>';
    return {cardId: card.id, sameNode: card === registeredCards.get('ce-sponsored-title')};
  }

  function getGridMetrics() {
    const {layout1} = getLayout1();
    const layoutRect = layout1.getBoundingClientRect();
    const cards = inspectAll();
    const slotRects = {};
    for (const id of ['AA29nEUY', 'nativead-river-3', 'ce-sponsored-title', 'ce-only-ad-attr', 'ce-only-native-label', 'nativead-river-4']) {
      if (cards[id]) {
        slotRects[id] = {
          visible: cards[id].visible,
          x: cards[id].x,
          y: cards[id].y,
          width: cards[id].width,
          height: cards[id].height,
        };
      }
    }
    return {
      layoutWidth: Math.round(layoutRect.width),
      layoutHeight: Math.round(layoutRect.height),
      slotRects,
    };
  }

  function createOutOfScopeLayout() {
    let host = document.getElementById('out-of-scope-wrapper');
    if (!host) {
      host = document.createElement('section');
      host.id = 'out-of-scope-wrapper';
      document.body.appendChild(host);
    }
    const layout = document.createElement('cs-responsive-feed-layout');
    layout.id = 'out-of-scope-layout';
    const sr = layout.attachShadow({mode: 'open'});
    sr.innerHTML =
      '<style>:host{display:grid;grid-template-columns:repeat(2,300px);grid-auto-rows:304px;gap:16px;margin-top:16px;}cs-responsive-card{display:block;width:300px;height:304px;background:#222;color:#fff;}</style>';
    const card = createDynamicCard({
      id: 'out-of-scope-ad',
      hasAd: true,
      hasLabel: true,
      title: 'Out-of-scope layout ad card (must not be hidden)',
      slot: 'auto',
    });
    sr.appendChild(card);
    host.appendChild(layout);
    return {layoutId: layout.id, cardId: card.id};
  }

  function inspectOutOfScopeCard(cardId = 'out-of-scope-ad') {
    const card = registeredCards.get(cardId);
    if (!card) return null;
    const rect = card.getBoundingClientRect();
    return {
      id: card.id,
      connected: card.isConnected,
      visible: isCardVisible(card),
      display: getComputedStyle(card).display,
      hasAdAttr: card.hasAttribute('ad'),
      hasNativeLabel: Boolean(card.shadowRoot?.querySelector('a.ad-label[data-native-label]')),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }

  function moveHiddenCardOutOfTargetChain(cardId = 'nativead-river-3') {
    const card = registeredCards.get(cardId);
    if (!card) throw new Error(cardId + ' not found');
    const outLayout = document.getElementById('out-of-scope-layout');
    if (!outLayout?.shadowRoot) throw new Error('out-of-scope-layout not created');
    card.style.gridArea = 'auto';
    outLayout.shadowRoot.appendChild(card);
    return {cardId: card.id, sameNode: card === registeredCards.get(cardId)};
  }

  function getFilterStats() {
    const s = window[Symbol.for('quietpage.shadowFilterStats')];
    return s ? {...s, observedScopes: [...s.observedScopes]} : null;
  }

  window.__MSN_REAL_REPLAY__ = {
    verifyFiveShadowLayers,
    inspectAll,
    appendScrollBatches,
    recyclePromotedToNormal,
    recycleNormalToPromoted,
    createOutOfScopeLayout,
    inspectOutOfScopeCard,
    moveHiddenCardOutOfTargetChain,
    getGridMetrics,
    getFilterStats,
  };
})();
</script>
</body>
</html>`;
}
