import {readFile} from 'node:fs/promises';
import {REAL_DOM_FIXTURE_PATH} from './real-fixture.mjs';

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
  <cs-responsive-card id="ce-sponsored-title" media-type="article" size="1u" style="grid-area:slot2;display:flex;" role="article">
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
 * Renders the zero-filter, zero-strong-retention lifecycle replay page built directly
 * on top of the verbatim 5-layer open Shadow DOM MSN fixture.
 *
 * Crucial design invariant:
 *   The fixture never keeps strong references to removed cards, layouts, or entry-points.
 *   Only WeakRef probes + uniquely named sentinel classes are attached to removed nodes,
 *   except when the caller explicitly invokes `installNegativeControlRetainedCards()`.
 */
export async function renderLifecycleReplayHtml({
  fixturePath = REAL_DOM_FIXTURE_PATH,
  seed = 20261203,
} = {}) {
  const rawFixture = await readFile(fixturePath, 'utf8');
  const layoutMarker =
    '<cs-responsive-feed-layout id="1" rendering="">\n                        <template shadowrootmode="open">';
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
  <title>MSN Long-Session Lifecycle & Reclamation Replay</title>
  <style>
    body { margin: 0; padding: 16px; background: #111; color: #eee; font-family: system-ui, sans-serif; }
    #page-shell { min-height: 680px; }
    #other-container { margin-top: 24px; padding: 12px; border: 1px solid #333; min-height: 320px; }
    #other-container cs-responsive-card { display: block; width: 300px; height: 304px; background: #262626; color: #fff; }
    #normal-page-content { margin-top: 16px; padding: 12px; background: #1a2433; color: #eef; }
  </style>
</head>
<body>
  <main id="page-shell">
    <div id="feed-host-wrapper">
${enrichedFixture}
    </div>
  </main>
  <section id="other-container" aria-label="Non-feed container">
    <div id="normal-page-content" role="region">Ordinary non-feed page content remains usable.</div>
  </section>
  <div id="other-shadow-shell"></div>
<script>
(() => {
  // Deterministic Mulberry32 PRNG (seeded) so operation patterns are reproducible.
  function createRng(initialSeed) {
    let a = initialSeed >>> 0;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const rng = createRng(${Number(seed) >>> 0});

  // Distinct sentinel classes so V8 HeapSnapshot can pinpoint surviving detached nodes cleanly.
  class RemovedPromotedCardSentinel {
    constructor(tag) { this.tag = tag; }
  }
  class RemovedNormalCardSentinel {
    constructor(tag) { this.tag = tag; }
  }
  class RemovedLayoutSentinel {
    constructor(tag) { this.tag = tag; }
  }
  class RemovedEntryPointSentinel {
    constructor(tag) { this.tag = tag; }
  }
  class NegativeControlCardSentinel {
    constructor(tag) { this.tag = tag; }
  }

  // WeakRef-only probe list. Holds no strong references to DOM nodes or sentinels.
  const weakProbes = [];
  let seqCounter = 0;

  function registerWeakProbe(node, kind, tag, SentinelCtor) {
    const sentinel = new SentinelCtor(tag);
    node.__msnLifecycleSentinel = sentinel;
    weakProbes.push({
      kind,
      tag,
      nodeRef: new WeakRef(node),
      sentinelRef: new WeakRef(sentinel),
    });
  }

  function queryChain() {
    const ep = document.querySelector('entry-point');
    const wvf = ep?.shadowRoot?.querySelector('waterfall-view-feed') || null;
    const sc = wvf?.shadowRoot?.querySelector('cs-super-container') || null;
    const layouts = sc?.shadowRoot
      ? Array.from(sc.shadowRoot.querySelectorAll('cs-responsive-feed-layout'))
      : [];
    const layout1 = sc?.shadowRoot?.querySelector('cs-responsive-feed-layout[id="1"]') || null;
    return {ep, wvf, sc, layouts, layout1};
  }

  function isCardVisible(card) {
    if (!card || !card.isConnected) return false;
    const cs = getComputedStyle(card);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0 || card.hidden) {
      return false;
    }
    const rect = card.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function describeCard(card) {
    if (!card) return null;
    const cs = getComputedStyle(card);
    const rect = card.getBoundingClientRect();
    return {
      id: card.id,
      connected: card.isConnected,
      visible: isCardVisible(card),
      computedDisplay: cs.display,
      inlineDisplay: card.style.getPropertyValue('display'),
      inlineDisplayPriority: card.style.getPropertyPriority('display'),
      hasAdAttr: card.hasAttribute('ad'),
      hasNativeLabel: Boolean(card.shadowRoot?.querySelector('a.ad-label[data-native-label]')),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }

  function createCard({id, hasAd, hasLabel, title, slot = 'auto', inlineDisplay = '', inlinePriority = ''}) {
    const card = document.createElement('cs-responsive-card');
    card.id = id;
    card.setAttribute('size', '1u');
    card.setAttribute('role', 'article');
    card.setAttribute('data-lifecycle-id', id);
    if (slot) card.style.gridArea = slot;
    if (inlineDisplay) {
      card.style.setProperty('display', inlineDisplay, inlinePriority || '');
    }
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
    return card;
  }

  function createLayout(id, cards) {
    const layout = document.createElement('cs-responsive-feed-layout');
    layout.id = id;
    const sr = layout.attachShadow({mode: 'open'});
    sr.innerHTML =
      '<style>:host{display:grid;grid-template-columns:repeat(3,300px);grid-auto-rows:304px;gap:16px;margin-top:16px;width:932px;grid-template-areas:"s0 s1 s2" "s3 s4 s5";}cs-responsive-card{display:block;width:300px;height:304px;background:#1f1f1f;color:#fff;}</style>';
    for (const c of cards) {
      sr.appendChild(c);
    }
    return layout;
  }

  function inspectActiveFeed() {
    const {ep, wvf, sc, layouts} = queryChain();
    const cards = {};
    let totalCards = 0;
    let promotedCount = 0;
    let promotedHidden = 0;
    let normalCount = 0;
    let normalVisible = 0;
    for (const layout of layouts) {
      if (!layout.shadowRoot) continue;
      for (const card of layout.shadowRoot.querySelectorAll('cs-responsive-card')) {
        const info = describeCard(card);
        info.layoutId = layout.id;
        cards[card.id] = info;
        totalCards += 1;
        const isDualPromoted = info.hasAdAttr && info.hasNativeLabel;
        if (isDualPromoted) {
          promotedCount += 1;
          if (!info.visible) promotedHidden += 1;
        } else {
          normalCount += 1;
          if (info.visible) normalVisible += 1;
        }
      }
    }
    return {
      hasEntryPoint: Boolean(ep),
      hasWvf: Boolean(wvf),
      hasSuperContainer: Boolean(sc),
      layoutCount: layouts.length,
      totalCards,
      promotedCount,
      promotedHidden,
      normalCount,
      normalVisible,
      cards,
    };
  }

  function getFilterStats() {
    const s = window[Symbol.for('quietpage.shadowFilterStats')];
    return s ? {...s, observedScopes: [...s.observedScopes]} : null;
  }

  function getWeakProbeSummary() {
    const byKind = {};
    let total = 0;
    let aliveNodes = 0;
    let aliveSentinels = 0;
    for (const p of weakProbes) {
      total += 1;
      const nAlive = Boolean(p.nodeRef.deref());
      const sAlive = Boolean(p.sentinelRef.deref());
      if (nAlive) aliveNodes += 1;
      if (sAlive) aliveSentinels += 1;
      if (!byKind[p.kind]) {
        byKind[p.kind] = {total: 0, aliveNodes: 0, aliveSentinels: 0, sampleAliveTags: []};
      }
      byKind[p.kind].total += 1;
      if (nAlive) byKind[p.kind].aliveNodes += 1;
      if (sAlive) byKind[p.kind].aliveSentinels += 1;
      if ((nAlive || sAlive) && byKind[p.kind].sampleAliveTags.length < 5) {
        byKind[p.kind].sampleAliveTags.push(p.tag);
      }
    }
    return {total, aliveNodes, aliveSentinels, byKind};
  }

  function clearWeakProbes() {
    weakProbes.length = 0;
  }

  function settle() {
    return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 25))));
  }

  /**
   * Executes one deterministic steady-state cycle:
   *  1. Insert 2 new layout bands (12 brand-new cards total: 4 dual-signal promoted, 4 normal, 2 ad-only, 2 label-only)
   *     including explicit inline display values ('', 'flex', 'block !important').
   *  2. Verify inserted cards' visibility.
   *  3. Bidirectional host recycling on persistent initial cards (nativead-river-4 and ce-sponsored-title) -> verify -> restore.
   *  4. Detach-and-reattach one promoted card out-of-scope (verify restored inline display/priority/visibility) -> back into scope (verify hidden again).
   *  5. Permanently remove band A card-by-card then layout, and band B as a whole layout, tagging all removed nodes with WeakRefs + sentinels and dropping all strong refs.
   */
  async function runSteadyStateCycle(cycleIndex, {expectFilterActive}) {
    const tStart = performance.now();
    const {sc, layout1} = queryChain();
    if (!sc?.shadowRoot || !layout1?.shadowRoot) {
      throw new Error('Missing feed chain during steady-state cycle ' + cycleIndex);
    }

    const roll = Math.floor(rng() * 1000);
    const bandAId = 'cycle-' + cycleIndex + '-bandA-' + roll;
    const bandBId = 'cycle-' + cycleIndex + '-bandB-' + roll;

    const makeBandCards = (prefix) => [
      createCard({id: prefix + '-ad-plain', hasAd: true, hasLabel: true, title: 'Promoted Plain ' + prefix, slot: 's0'}),
      createCard({id: prefix + '-ad-flex', hasAd: true, hasLabel: true, title: 'Promoted Flex ' + prefix, slot: 's1', inlineDisplay: 'flex'}),
      createCard({id: prefix + '-normal-1', hasAd: false, hasLabel: false, title: 'Normal Story ' + prefix, slot: 's2'}),
      createCard({id: prefix + '-normal-2', hasAd: false, hasLabel: false, title: 'Sponsored Policy Debate ' + prefix, slot: 's3'}),
      createCard({id: prefix + '-only-ad', hasAd: true, hasLabel: false, title: 'Only Ad Attr ' + prefix, slot: 's4'}),
      createCard({id: prefix + '-only-label', hasAd: false, hasLabel: true, title: 'Only Label ' + prefix, slot: 's5'}),
    ];

    const bandACards = makeBandCards('c' + cycleIndex + '-a');
    const bandBCards = makeBandCards('c' + cycleIndex + '-b');
    // Give band B's second ad an !important inline display to exercise priority preservation.
    bandBCards[1].style.setProperty('display', 'inline-block', 'important');

    let bandA = createLayout(bandAId, bandACards);
    let bandB = createLayout(bandBId, bandBCards);

    const tInsert0 = performance.now();
    sc.shadowRoot.appendChild(bandA);
    sc.shadowRoot.appendChild(bandB);
    const insertSyncMs = performance.now() - tInsert0;

    await settle();

    // Check inserted batch visibility
    const insertedCheck = {
      adPlainVisible: isCardVisible(bandACards[0]),
      adFlexVisible: isCardVisible(bandACards[1]),
      normalVisible: isCardVisible(bandACards[2]),
      onlyAdVisible: isCardVisible(bandACards[4]),
      onlyLabelVisible: isCardVisible(bandACards[5]),
      bandBAdImpVisible: isCardVisible(bandBCards[1]),
    };

    // Bidirectional recycling on persistent initial hosts
    const pCard = layout1.shadowRoot.querySelector('#nativead-river-4');
    const nCard = layout1.shadowRoot.querySelector('#ce-sponsored-title');
    if (!pCard || !nCard) throw new Error('Missing persistent cards for recycling');

    // Step 3a: promoted -> normal
    pCard.removeAttribute('ad');
    pCard.shadowRoot.querySelector('a.ad-label[data-native-label]')?.remove();
    // Step 3b: normal -> promoted
    nCard.setAttribute('ad', '');
    const tmpRow = document.createElement('div');
    tmpRow.className = 'action-row cycle-temp-label';
    tmpRow.innerHTML = '<a data-native-label="" class="ad-label" href="https://example.test/recycled">Sponsored</a>';
    nCard.shadowRoot.querySelector('.body').appendChild(tmpRow);
    await settle();

    const recycleMid = {
      p2nVisible: isCardVisible(pCard),
      n2pVisible: isCardVisible(nCard),
    };

    // Restore both persistent hosts to original roles (returning to exact initial state)
    pCard.setAttribute('ad', '');
    const pActionRow = pCard.shadowRoot.querySelector('.action-row');
    if (pActionRow && !pActionRow.querySelector('a.ad-label[data-native-label]')) {
      const a = document.createElement('a');
      a.setAttribute('data-native-label', '');
      a.className = 'ad-label';
      a.href = 'https://booking.com/index.html';
      a.textContent = 'Sponsored';
      pActionRow.prepend(a);
    }
    nCard.removeAttribute('ad');
    nCard.shadowRoot.querySelector('.cycle-temp-label')?.remove();
    await settle();

    const recycleEnd = {
      pRestoredHidden: !isCardVisible(pCard),
      nRestoredVisible: isCardVisible(nCard),
      nRestoredInlineDisplay: nCard.style.getPropertyValue('display'),
    };

    // Step 4: Detach-and-reattach a promoted card with inline display:flex
    const otherContainer = document.getElementById('other-container');
    const detachCard = bandACards[1]; // inlineDisplay='flex'
    otherContainer.appendChild(detachCard);
    await settle();
    const detachedOutState = describeCard(detachCard);

    // Re-attach back into bandA
    bandA.shadowRoot.appendChild(detachCard);
    await settle();
    const reattachedInState = describeCard(detachCard);

    // Step 5: Permanently remove band A (card-by-card then layout) and band B (whole layout at once)
    // Tag removed nodes with WeakRefs + sentinels; drop all strong references immediately.
    const tRemove0 = performance.now();
    for (const c of bandACards) {
      const isPromoted = c.hasAttribute('ad') && Boolean(c.shadowRoot?.querySelector('a.ad-label[data-native-label]'));
      registerWeakProbe(
        c,
        isPromoted ? 'cycle-card-remove-promoted' : 'cycle-card-remove-normal',
        c.id,
        isPromoted ? RemovedPromotedCardSentinel : RemovedNormalCardSentinel,
      );
      c.remove();
    }
    registerWeakProbe(bandA, 'cycle-layout-remove-empty', bandA.id, RemovedLayoutSentinel);
    bandA.remove();

    for (const c of bandBCards) {
      const isPromoted = c.hasAttribute('ad') && Boolean(c.shadowRoot?.querySelector('a.ad-label[data-native-label]'));
      registerWeakProbe(
        c,
        isPromoted ? 'cycle-whole-layout-promoted' : 'cycle-whole-layout-normal',
        c.id,
        isPromoted ? RemovedPromotedCardSentinel : RemovedNormalCardSentinel,
      );
    }
    registerWeakProbe(bandB, 'cycle-layout-remove-whole', bandB.id, RemovedLayoutSentinel);
    bandB.remove();
    const removeSyncMs = performance.now() - tRemove0;

    // Clear local arrays/references before settle
    bandACards.length = 0;
    bandBCards.length = 0;
    bandA = null;
    bandB = null;

    await settle();
    const totalMs = performance.now() - tStart;

    const endFeed = inspectActiveFeed();

    return {
      cycleIndex,
      expectFilterActive,
      insertSyncMs: Math.round(insertSyncMs * 100) / 100,
      removeSyncMs: Math.round(removeSyncMs * 100) / 100,
      totalMs: Math.round(totalMs * 100) / 100,
      insertedCheck,
      recycleMid,
      recycleEnd,
      detachedOutState,
      reattachedInState,
      endActiveLayoutCount: endFeed.layoutCount,
      endActiveCardCount: endFeed.totalCards,
      endPromotedHidden: endFeed.promotedHidden,
      endNormalVisible: endFeed.normalVisible,
      stats: getFilterStats(),
    };
  }

  /**
   * Test-only negative control: creates 2 promoted cards inside layout1, waits for hiding,
   * removes them from DOM, and intentionally holds strong references in window.__NEGATIVE_CONTROL_LEAK__
   * so the GC / WeakRef / HeapSnapshot harness proves it can detect real leaks.
   */
  async function installNegativeControlRetainedCards(count = 2) {
    const {layout1} = queryChain();
    if (!layout1?.shadowRoot) throw new Error('layout1 missing for negative control');
    window.__NEGATIVE_CONTROL_LEAK__ = window.__NEGATIVE_CONTROL_LEAK__ || [];
    const created = [];
    for (let i = 0; i < count; i += 1) {
      seqCounter += 1;
      const id = 'neg-ctrl-leak-' + seqCounter;
      const card = createCard({
        id,
        hasAd: true,
        hasLabel: true,
        title: 'Negative Control Retained Card ' + seqCounter,
        slot: 'auto',
      });
      layout1.shadowRoot.appendChild(card);
      created.push(card);
    }
    await settle();
    const hiddenBeforeRemove = created.map((c) => !isCardVisible(c));
    for (const card of created) {
      registerWeakProbe(card, 'negative-control', card.id, NegativeControlCardSentinel);
      card.remove();
      window.__NEGATIVE_CONTROL_LEAK__.push(card);
    }
    await settle();
    return {count, hiddenBeforeRemove};
  }

  function releaseNegativeControl() {
    if (window.__NEGATIVE_CONTROL_LEAK__) {
      window.__NEGATIVE_CONTROL_LEAK__.length = 0;
      delete window.__NEGATIVE_CONTROL_LEAK__;
    }
  }

  /**
   * Edge Case A: Permanently remove top-level <entry-point> as a whole with no subsequent feed mutations.
   */
  async function scenarioPermanentRemoveEntryPoint() {
    const {ep, wvf, sc, layout1} = queryChain();
    if (!ep || !layout1?.shadowRoot) throw new Error('Missing entry-point chain');

    // Add 2 fresh promoted cards + 1 normal card before removing entry-point
    const extraAd = createCard({id: 'ep-perm-ad', hasAd: true, hasLabel: true, title: 'EP Perm Ad', inlineDisplay: 'flex'});
    const extraNormal = createCard({id: 'ep-perm-normal', hasAd: false, hasLabel: false, title: 'EP Perm Normal'});
    layout1.shadowRoot.appendChild(extraAd);
    layout1.shadowRoot.appendChild(extraNormal);
    await settle();

    const beforeRemove = {
      ad3Visible: isCardVisible(layout1.shadowRoot.querySelector('#nativead-river-3')),
      ad4Visible: isCardVisible(layout1.shadowRoot.querySelector('#nativead-river-4')),
      extraAdVisible: isCardVisible(extraAd),
      extraNormalVisible: isCardVisible(extraNormal),
    };

    for (const card of layout1.shadowRoot.querySelectorAll('cs-responsive-card')) {
      const isPromoted = card.hasAttribute('ad') && Boolean(card.shadowRoot?.querySelector('a.ad-label[data-native-label]'));
      registerWeakProbe(
        card,
        isPromoted ? 'ep-perm-remove-promoted' : 'ep-perm-remove-normal',
        'ep-perm:' + card.id,
        isPromoted ? RemovedPromotedCardSentinel : RemovedNormalCardSentinel,
      );
    }
    registerWeakProbe(layout1, 'ep-perm-remove-layout', 'ep-perm:layout1', RemovedLayoutSentinel);
    registerWeakProbe(ep, 'ep-perm-remove-ep', 'ep-perm:entry-point', RemovedEntryPointSentinel);

    // Permanently remove entry-point and perform no further mutations on the feed subtree.
    ep.remove();
    await settle();

    return {
      beforeRemove,
      entryPointConnected: Boolean(document.querySelector('entry-point')),
      normalContentVisible: isCardVisible(document.getElementById('normal-page-content')),
      stats: getFilterStats(),
    };
  }

  /**
   * Edge Case B: Permanently remove the light-DOM wrapper (#feed-host-wrapper) containing <entry-point>.
   */
  async function scenarioPermanentRemoveWrapper() {
    const wrapper = document.getElementById('feed-host-wrapper');
    const {ep, layout1} = queryChain();
    if (!wrapper || !ep || !layout1?.shadowRoot) throw new Error('Missing wrapper or entry-point');

    const beforeRemove = {
      ad3Visible: isCardVisible(layout1.shadowRoot.querySelector('#nativead-river-3')),
      ad4Visible: isCardVisible(layout1.shadowRoot.querySelector('#nativead-river-4')),
    };

    for (const card of layout1.shadowRoot.querySelectorAll('cs-responsive-card')) {
      const isPromoted = card.hasAttribute('ad') && Boolean(card.shadowRoot?.querySelector('a.ad-label[data-native-label]'));
      registerWeakProbe(
        card,
        isPromoted ? 'wrapper-remove-promoted' : 'wrapper-remove-normal',
        'wrapper:' + card.id,
        isPromoted ? RemovedPromotedCardSentinel : RemovedNormalCardSentinel,
      );
    }
    registerWeakProbe(ep, 'wrapper-remove-ep', 'wrapper:entry-point', RemovedEntryPointSentinel);

    wrapper.remove();
    await settle();

    return {
      beforeRemove,
      entryPointConnected: Boolean(document.querySelector('entry-point')),
      normalContentVisible: isCardVisible(document.getElementById('normal-page-content')),
      stats: getFilterStats(),
    };
  }

  /**
   * Edge Case C: Move full subtrees to other containers while keeping normal page content usable,
   * checking original inline display, priority, and actual visibility of every connected node.
   */
  async function scenarioMoveSubtreesToOtherContainers() {
    const {ep, wvf, sc, layout1} = queryChain();
    if (!ep || !wvf || !sc || !layout1?.shadowRoot) throw new Error('Missing feed chain');
    const otherContainer = document.getElementById('other-container');
    const otherShadowShell = document.getElementById('other-shadow-shell');

    // Create 3 cards with distinct original inline display + priority in a dedicated layout band
    const cPlain = createCard({id: 'move-sub-plain', hasAd: true, hasLabel: true, title: 'Move Sub Plain'});
    const cFlex = createCard({id: 'move-sub-flex', hasAd: true, hasLabel: true, title: 'Move Sub Flex', inlineDisplay: 'flex'});
    const cImp = createCard({id: 'move-sub-imp', hasAd: true, hasLabel: true, title: 'Move Sub Imp', inlineDisplay: 'grid', inlinePriority: 'important'});
    const cNorm = createCard({id: 'move-sub-norm', hasAd: false, hasLabel: false, title: 'Move Sub Normal', inlineDisplay: 'inline-block'});
    const moveLayout = createLayout('move-sub-layout', [cPlain, cFlex, cImp, cNorm]);
    sc.shadowRoot.appendChild(moveLayout);
    await settle();

    const beforeLayoutMove = {
      plain: describeCard(cPlain),
      flex: describeCard(cFlex),
      imp: describeCard(cImp),
      norm: describeCard(cNorm),
    };

    // Subcase C1: Move whole layout band out of cs-super-container into #other-container (light DOM)
    otherContainer.appendChild(moveLayout);
    await settle();
    const afterLayoutMoveOut = {
      plain: describeCard(cPlain),
      flex: describeCard(cFlex),
      imp: describeCard(cImp),
      norm: describeCard(cNorm),
      normalPageContentVisible: isCardVisible(document.getElementById('normal-page-content')),
    };

    // Subcase C1-reattach: Move layout band back into cs-super-container -> promoted card must be hidden again.
    sc.shadowRoot.appendChild(moveLayout);
    await settle();
    const afterLayoutReattach = {
      plain: describeCard(cPlain),
      flex: describeCard(cFlex),
      imp: describeCard(cImp),
      norm: describeCard(cNorm),
    };

    // Clean up moveLayout back into otherContainer for C2, wait—let's remove moveLayout cleanly before C2
    moveLayout.remove();
    await settle();

    // Subcase C2: Move entire <entry-point> into another host's shadowRoot (#other-shadow-shell)
    // Now ep.getRootNode() !== document, so ep is outside the verified top-level feed chain.
    // Give nativead-river-3 an explicit inline display before initial hide? We'll also add fresh flex/important cards in layout1.
    const epMoveFlex = createCard({id: 'ep-move-flex', hasAd: true, hasLabel: true, title: 'EP Move Flex', inlineDisplay: 'flex'});
    const epMoveImp = createCard({id: 'ep-move-imp', hasAd: true, hasLabel: true, title: 'EP Move Imp', inlineDisplay: 'block', inlinePriority: 'important'});
    layout1.shadowRoot.appendChild(epMoveFlex);
    layout1.shadowRoot.appendChild(epMoveImp);
    await settle();

    const beforeEpMoveToShadow = {
      ad3: describeCard(layout1.shadowRoot.querySelector('#nativead-river-3')),
      epMoveFlex: describeCard(epMoveFlex),
      epMoveImp: describeCard(epMoveImp),
      video: describeCard(layout1.shadowRoot.querySelector('#AA29nEUY')),
    };

    const shellSr = otherShadowShell.shadowRoot || otherShadowShell.attachShadow({mode: 'open'});
    shellSr.innerHTML = '<style>:host{display:block;margin-top:16px;}</style><div id="shell-normal" style="padding:8px;background:#234;">Shell normal content</div>';
    shellSr.appendChild(ep);
    await settle();

    const afterEpMoveToShadow = {
      epRootIsDocument: ep.getRootNode() === document,
      ad3: describeCard(layout1.shadowRoot.querySelector('#nativead-river-3')),
      epMoveFlex: describeCard(epMoveFlex),
      epMoveImp: describeCard(epMoveImp),
      video: describeCard(layout1.shadowRoot.querySelector('#AA29nEUY')),
      shellNormalVisible: isCardVisible(shellSr.querySelector('#shell-normal')),
      normalPageContentVisible: isCardVisible(document.getElementById('normal-page-content')),
    };

    // Subcase C3: Move <entry-point> back into document (#feed-host-wrapper) -> promoted cards must be hidden again.
    document.getElementById('feed-host-wrapper').appendChild(ep);
    await settle();

    const afterEpMoveBackToDoc = {
      epRootIsDocument: ep.getRootNode() === document,
      ad3: describeCard(layout1.shadowRoot.querySelector('#nativead-river-3')),
      epMoveFlex: describeCard(epMoveFlex),
      epMoveImp: describeCard(epMoveImp),
      video: describeCard(layout1.shadowRoot.querySelector('#AA29nEUY')),
    };

    return {
      beforeLayoutMove,
      afterLayoutMoveOut,
      afterLayoutReattach,
      beforeEpMoveToShadow,
      afterEpMoveToShadow,
      afterEpMoveBackToDoc,
      stats: getFilterStats(),
    };
  }

  /**
   * Edge Case D: After initial entry-point exists (so bootstrap topObs is disconnected / never created),
   * remove entry-point and insert a brand-new entry-point:
   *  D1: Created off-DOM in an earlier task (attachShadow already ran while disconnected), then appended to document.
   *  D2: Parsed via Declarative Shadow DOM (setHTMLUnsafe), which never invokes Element.prototype.attachShadow.
   */
  async function scenarioReplaceEntryPointAfterBootstrap() {
    const wrapper = document.getElementById('feed-host-wrapper');
    const oldEp = document.querySelector('entry-point');
    if (oldEp) oldEp.remove();
    await settle();

    // D1: Build a complete 5-layer entry-point off-DOM, wait a task so attachShadow microtasks already flushed while disconnected, then append.
    const newEp = document.createElement('entry-point');
    newEp.id = 'ep-replaced-offdom';
    const epSr = newEp.attachShadow({mode: 'open'});
    const newWvf = document.createElement('waterfall-view-feed');
    const wvfSr = newWvf.attachShadow({mode: 'open'});
    const newSc = document.createElement('cs-super-container');
    const scSr = newSc.attachShadow({mode: 'open'});
    const d1Ad = createCard({id: 'd1-offdom-ad', hasAd: true, hasLabel: true, title: 'D1 OffDOM Ad'});
    const d1Normal = createCard({id: 'd1-offdom-normal', hasAd: false, hasLabel: false, title: 'D1 OffDOM Normal'});
    const newLayout = createLayout('d1-layout', [d1Ad, d1Normal]);
    scSr.appendChild(newLayout);
    wvfSr.appendChild(newSc);
    epSr.appendChild(newWvf);

    // Wait a full macrotask so attachShadow microtasks ran while disconnected.
    await settle();

    wrapper.appendChild(newEp);
    await settle();

    const d1Result = {
      ad: describeCard(d1Ad),
      normal: describeCard(d1Normal),
    };

    // D2: Remove D1 entry-point and insert Declarative Shadow DOM entry-point via setHTMLUnsafe
    newEp.remove();
    await settle();

    const d2Container = document.createElement('div');
    d2Container.id = 'd2-dsd-host';
    d2Container.setHTMLUnsafe(\`
      <entry-point id="ep-replaced-dsd">
        <template shadowrootmode="open">
          <waterfall-view-feed>
            <template shadowrootmode="open">
              <cs-super-container>
                <template shadowrootmode="open">
                  <cs-responsive-feed-layout id="d2-layout">
                    <template shadowrootmode="open">
                      <style>:host{display:grid;grid-template-columns:repeat(2,300px);grid-auto-rows:304px;gap:16px;}cs-responsive-card{display:block;width:300px;height:304px;background:#1f1f1f;color:#fff;}</style>
                      <cs-responsive-card id="d2-dsd-ad" ad="" size="1u" role="article">
                        <template shadowrootmode="open">
                          <div class="root"><a data-native-label="" class="ad-label" href="https://example.test/ad">Sponsored</a></div>
                        </template>
                      </cs-responsive-card>
                      <cs-responsive-card id="d2-dsd-normal" size="1u" role="article">
                        <template shadowrootmode="open">
                          <div class="root"><a class="heading" href="https://example.test/news">Normal News D2</a></div>
                        </template>
                      </cs-responsive-card>
                    </template>
                  </cs-responsive-feed-layout>
                </template>
              </cs-super-container>
            </template>
          </waterfall-view-feed>
        </template>
      </entry-point>
    \`);
    wrapper.appendChild(d2Container);
    await settle();

    const d2Chain = queryChain();
    const d2Layout = d2Chain.sc?.shadowRoot?.querySelector('#d2-layout');
    const d2Result = {
      hasD2Layout: Boolean(d2Layout),
      ad: describeCard(d2Layout?.shadowRoot?.querySelector('#d2-dsd-ad')),
      normal: describeCard(d2Layout?.shadowRoot?.querySelector('#d2-dsd-normal')),
    };

    return {
      d1Result,
      d2Result,
      stats: getFilterStats(),
    };
  }

  window.__MSN_LIFECYCLE__ = {
    inspectActiveFeed,
    getFilterStats,
    getWeakProbeSummary,
    clearWeakProbes,
    runSteadyStateCycle,
    installNegativeControlRetainedCards,
    releaseNegativeControl,
    scenarioPermanentRemoveEntryPoint,
    scenarioPermanentRemoveWrapper,
    scenarioMoveSubtreesToOtherContainers,
    scenarioReplaceEntryPointAfterBootstrap,
  };
})();
</script>
</body>
</html>`;
}
