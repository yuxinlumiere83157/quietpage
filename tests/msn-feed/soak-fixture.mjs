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
  <!-- Counterexample: normal news card whose title contains the word "Sponsored" (explicit inline display:flex) -->
  <cs-responsive-card id="ce-sponsored-title" media-type="article" size="1u" style="grid-area:slot2;display:flex;" role="article">
    <template shadowrootmode="open">
      <div class="root"><div class="content-card-container"><div class="body"><div class="text">
        <a class="heading" id="heading" href="https://www.msn.com/en-nz/news/tech/sponsored-labels">Why Sponsored Content Labels Matter in Digital News</a>
      </div></div></div></div>
    </template>
  </cs-responsive-card>

  <!-- Counterexample: single signal ONLY (host has [ad], shadowRoot has NO a.ad-label[data-native-label]) -->
  <cs-responsive-card id="ce-only-ad-attr" ad="" media-type="image" size="1u" style="grid-area:slot3;" role="article">
    <template shadowrootmode="open">
      <div class="root"><div class="content-card-container"><div class="body"><div class="text">
        <a class="heading" id="heading" href="https://www.msn.com/en-nz/news/other/single-signal-host-only">Single-signal counterexample: host [ad] only</a>
      </div></div></div></div>
    </template>
  </cs-responsive-card>

  <!-- Counterexample: single signal ONLY (NO [ad] on host, shadowRoot has a.ad-label[data-native-label]) -->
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
 * Renders the zero-filter, bounded-memory long-duration MSN soak replay page built directly
 * on top of the verbatim 5-layer open Shadow DOM fixture (dom-fixture.html).
 *
 * Design invariants:
 * - Zero built-in ad-hiding CSS or JS (only the loaded production extension may hide cards).
 * - Identical deterministic append, cap-eviction, bidirectional recycle, and move-out/back
 *   operation sequence across Paused and Enabled groups for a given seed and config.
 * - Strictly capped active connected card count once ramp-up completes.
 * - O(1) bounded fixture state (never retains strong refs to removed cards/layouts, and caps
 *   WeakRef probes in a fixed-size ring buffer so fixture overhead does not drift over time).
 * - Read-only stage verification (`verifyStageReadOnly`) performs ZERO DOM mutations so the
 *   post-scroll idle phase remains completely quiescent.
 */
export async function renderSoakReplayHtml({
  fixturePath = REAL_DOM_FIXTURE_PATH,
  seed = 20261204,
  maxDynamicBands = 10,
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

  const safeSeed = Number(seed) >>> 0;
  const safeMaxDynamicBands = Math.max(1, Math.floor(Number(maxDynamicBands) || 10));

  return `<!doctype html>
<html lang="en-nz">
<head>
  <meta charset="utf-8">
  <title>MSN Long-Duration Soak Replay</title>
  <style>
    body { margin: 0; padding: 16px; background: #111; color: #eee; font-family: system-ui, sans-serif; }
    #page-shell { min-height: 680px; }
    #moved-card-container { margin-top: 24px; padding: 12px; border: 1px solid #333; min-height: 320px; display: flex; flex-wrap: wrap; gap: 16px; }
    #moved-card-container cs-responsive-card { display: block; width: 300px; height: 304px; background: #262626; color: #fff; border-radius: 8px; overflow: hidden; box-sizing: border-box; }
    #out-of-chain-host { margin-top: 24px; padding: 12px; border: 1px solid #334; min-height: 320px; }
    #normal-page-content { margin-top: 16px; padding: 12px; background: #1a2433; color: #eef; }
  </style>
</head>
<body>
  <main id="page-shell">
    <div id="feed-host-wrapper">
${enrichedFixture}
    </div>
  </main>
  <section id="moved-card-container" aria-label="Out-of-chain moved card host"></section>
  <section id="out-of-chain-host" aria-label="Out-of-chain shadow host"></section>
  <div id="normal-page-content" role="region">Ordinary non-feed page content remains usable.</div>
<script>
(() => {
  const MAX_DYNAMIC_BANDS = ${safeMaxDynamicBands};
  const MAX_WEAK_PROBES = 120;
  const MAX_FAILURE_LOG = 50;

  // Deterministic Mulberry32 PRNG so Paused and Enabled execute the exact same sequence.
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
  const rng = createRng(${safeSeed});

  // Distinct sentinel classes for post-idle diagnostic HeapSnapshot / WeakRef inspection.
  class RemovedPromotedCardSentinel {
    constructor(tag) { this.tag = tag; }
  }
  class RemovedNormalCardSentinel {
    constructor(tag) { this.tag = tag; }
  }
  class RemovedLayoutSentinel {
    constructor(tag) { this.tag = tag; }
  }

  // O(1) fixed-size circular buffer of WeakRef probes (ZERO linear memory growth over soak).
  const weakProbes = new Array(MAX_WEAK_PROBES);
  let weakProbeCursor = 0;
  let weakProbeCount = 0;

  function recordWeakProbe(node, kind, tag, SentinelCtor) {
    const sentinel = new SentinelCtor(tag);
    node.__msnSoakSentinel = sentinel;
    weakProbes[weakProbeCursor % MAX_WEAK_PROBES] = {
      kind,
      tag,
      nodeRef: new WeakRef(node),
      sentinelRef: new WeakRef(sentinel),
    };
    weakProbeCursor += 1;
    if (weakProbeCount < MAX_WEAK_PROBES) weakProbeCount += 1;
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

  // Persistent identity registry: ONLY holds references to the fixed persistent nodes that stay
  // connected for the entire session (never any dynamic/removed card or layout).
  const persistentNodes = new Map();
  function registerPersistentInitialNodes() {
    const {layout1} = queryChain();
    if (!layout1?.shadowRoot) return;
    for (const id of [
      'AA29nEUY',
      'nativead-river-3',
      'nativead-river-4',
      'ce-sponsored-title',
      'ce-only-ad-attr',
      'ce-only-native-label',
    ]) {
      const el = layout1.shadowRoot.querySelector('#' + CSS.escape(id));
      if (el && !persistentNodes.has(id)) persistentNodes.set(id, el);
    }
  }
  registerPersistentInitialNodes();

  // Dynamic bands currently mounted inside cs-super-container.shadowRoot (bounded to MAX_DYNAMIC_BANDS).
  // Entries are shifted out and dropped immediately upon eviction.
  const activeDynamicBandIds = [];
  let bandSeq = 0;

  const opCounters = {
    ticksCompleted: 0,
    rampUpCompleted: false,
    bandsAppended: 0,
    bandsRemoved: 0,
    appends: 0,
    removals: 0,
    recyclesPromotedToNormal: 0,
    recyclesNormalToPromoted: 0,
    movesOutOfChain: 0,
    movesBackToChain: 0,
    totalCardChanges: 0,
    scrollEvents: 0,
    assertionChecks: 0,
    assertionFailureCount: 0,
  };
  const assertionFailures = [];

  function check(ok, label, detail) {
    opCounters.assertionChecks += 1;
    if (!ok) {
      opCounters.assertionFailureCount += 1;
      if (assertionFailures.length < MAX_FAILURE_LOG) {
        assertionFailures.push({label, detail});
      }
    }
    return ok;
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
      mediaType: card.getAttribute('media-type') || '',
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }

  function createCard({
    id,
    hasAd,
    hasLabel,
    title,
    slot = 'auto',
    mediaType = 'image',
    inlineDisplay = '',
    inlinePriority = '',
  }) {
    const card = document.createElement('cs-responsive-card');
    card.id = id;
    card.setAttribute('size', '1u');
    card.setAttribute('media-type', mediaType);
    card.setAttribute('role', 'article');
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
      '<div class="root"><div class="content-card-container">' +
      (mediaType === 'video'
        ? '<div class="video-container" is-playing="false"><video class="media" muted="" playsinline="true" preload="none"></video></div>'
        : '') +
      '<div class="body"><div class="text">' +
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
      '<style>:host{display:grid;grid-template-columns:repeat(3,300px);grid-auto-rows:304px;gap:16px;margin-top:16px;width:932px;grid-template-areas:"s0 s1 s2" "s3 s4 s5";}cs-responsive-card{display:block;width:300px;height:304px;background:#1f1f1f;color:#fff;border-radius:8px;overflow:hidden;box-sizing:border-box;}</style>';
    for (const c of cards) {
      sr.appendChild(c);
    }
    return layout;
  }

  function settleFrame() {
    return new Promise((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => resolve());
      });
    });
  }

  function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function createBandWithSixCards(prefix) {
    const cards = [
      createCard({id: prefix + '-ad-plain', hasAd: true, hasLabel: true, title: 'Promoted Offer ' + prefix, slot: 's0', mediaType: 'image'}),
      createCard({id: prefix + '-ad-flex', hasAd: true, hasLabel: true, title: 'Promoted Flex ' + prefix, slot: 's1', mediaType: 'image', inlineDisplay: 'flex'}),
      createCard({id: prefix + '-video-normal', hasAd: false, hasLabel: false, title: 'Same-Size Video Story ' + prefix, slot: 's2', mediaType: 'video'}),
      createCard({id: prefix + '-sponsored-title', hasAd: false, hasLabel: false, title: 'Why Sponsored Coverage Debates Grow ' + prefix, slot: 's3', mediaType: 'article'}),
      createCard({id: prefix + '-only-ad', hasAd: true, hasLabel: false, title: 'Single Signal Host Ad Only ' + prefix, slot: 's4', mediaType: 'image'}),
      createCard({id: prefix + '-only-label', hasAd: false, hasLabel: true, title: 'Single Signal Shadow Label Only ' + prefix, slot: 's5', mediaType: 'image'}),
    ];
    return cards;
  }

  function appendOneBand() {
    const {sc} = queryChain();
    if (!sc?.shadowRoot) throw new Error('cs-super-container shadowRoot missing');
    bandSeq += 1;
    const roll = Math.floor(rng() * 10000);
    const bandId = 'soak-band-' + bandSeq + '-' + roll;
    const cards = createBandWithSixCards('b' + bandSeq);
    const layout = createLayout(bandId, cards);
    sc.shadowRoot.appendChild(layout);
    activeDynamicBandIds.push(bandId);
    opCounters.bandsAppended += 1;
    opCounters.appends += cards.length;
    opCounters.totalCardChanges += cards.length;
    return {bandId, layout, cards};
  }

  function evictOldestBandIfOverCap(removeCardByCard) {
    if (activeDynamicBandIds.length <= MAX_DYNAMIC_BANDS) return 0;
    const {sc} = queryChain();
    if (!sc?.shadowRoot) throw new Error('cs-super-container shadowRoot missing during eviction');
    const oldestId = activeDynamicBandIds.shift();
    const layout = sc.shadowRoot.querySelector('#' + CSS.escape(oldestId));
    if (!layout) throw new Error('Expected dynamic band not found for eviction: ' + oldestId);

    const cards = layout.shadowRoot ? Array.from(layout.shadowRoot.querySelectorAll('cs-responsive-card')) : [];
    for (const c of cards) {
      const isPromoted = c.hasAttribute('ad') && Boolean(c.shadowRoot?.querySelector('a.ad-label[data-native-label]'));
      recordWeakProbe(
        c,
        removeCardByCard
          ? (isPromoted ? 'evict-card-promoted' : 'evict-card-normal')
          : (isPromoted ? 'evict-whole-layout-promoted' : 'evict-whole-layout-normal'),
        c.id,
        isPromoted ? RemovedPromotedCardSentinel : RemovedNormalCardSentinel,
      );
      if (removeCardByCard) {
        c.remove();
      }
    }
    recordWeakProbe(
      layout,
      removeCardByCard ? 'evict-layout-empty' : 'evict-layout-whole',
      layout.id,
      RemovedLayoutSentinel,
    );
    layout.remove();

    opCounters.bandsRemoved += 1;
    opCounters.removals += cards.length;
    opCounters.totalCardChanges += cards.length;
    return cards.length;
  }

  /**
   * Ramp-up phase: populates the active feed window up to the exact cap (1 initial layout +
   * MAX_DYNAMIC_BANDS dynamic layouts = 66 active feed cards), mounts the persistent
   * out-of-chain dual-signal card, and creates + hides + moves out the persistent
   * moved-out-of-chain card.
   */
  async function runRampUp({expectFilterActive}) {
    if (opCounters.rampUpCompleted) return getOpCounters();
    registerPersistentInitialNodes();

    // 1. Mount persistent out-of-chain dual-signal card inside a non-feed shadow tree
    const outHost = document.getElementById('out-of-chain-host');
    const outHostSr = outHost.shadowRoot || outHost.attachShadow({mode: 'open'});
    outHostSr.innerHTML = '<style>:host{display:block;}</style>';
    const outCard = createCard({
      id: 'out-of-chain-dual-ad',
      hasAd: true,
      hasLabel: true,
      title: 'Out-of-chain dual-signal card (must stay visible)',
      slot: 's0',
      mediaType: 'image',
    });
    const outLayout = createLayout('out-of-chain-layout', [outCard]);
    outHostSr.appendChild(outLayout);
    persistentNodes.set('out-of-chain-dual-ad', outCard);

    // 2. Create a promoted card inside layout#1, verify hidden when enabled, then move out to #moved-card-container
    const {layout1} = queryChain();
    const movedCard = createCard({
      id: 'moved-out-persistent-ad',
      hasAd: true,
      hasLabel: true,
      title: 'Persistent moved-out hidden card',
      slot: 'auto',
      mediaType: 'image',
      inlineDisplay: 'flex',
    });
    layout1.shadowRoot.appendChild(movedCard);
    await settleFrame();
    check(
      isCardVisible(movedCard) === !expectFilterActive,
      'rampup-moved-card-before-move-out',
      describeCard(movedCard),
    );
    document.getElementById('moved-card-container').appendChild(movedCard);
    persistentNodes.set('moved-out-persistent-ad', movedCard);
    await settleFrame();
    const movedDesc = describeCard(movedCard);
    check(
      movedDesc.visible === true &&
        movedDesc.inlineDisplay === 'flex' &&
        movedDesc.inlineDisplayPriority === '' &&
        movedDesc.computedDisplay === 'flex',
      'rampup-moved-card-after-move-out',
      movedDesc,
    );

    // 3. Fill rolling window up to MAX_DYNAMIC_BANDS
    for (let i = 0; i < MAX_DYNAMIC_BANDS; i += 1) {
      appendOneBand();
    }
    await settleFrame();

    opCounters.rampUpCompleted = true;
    return getOpCounters();
  }

  /**
   * Executes one deterministic steady-state soak tick:
   * - Appends 1 new dynamic band (6 cards)
   * - Performs bidirectional in-place recycling on persistent nodes (#nativead-river-4 p->n, #ce-sponsored-title n->p)
   * - Moves a hidden promoted card (inline display:flex) out of target chain into #moved-card-container
   * - Settles & verifies visibility + exact DOM node identity
   * - Restores both recycled persistent nodes and moves the promoted card back into target chain
   * - Evicts the oldest dynamic band to hold connected cards at the exact cap (alternating card-by-card vs whole-layout)
   * - Scrolls window along the feed
   * - Settles & verifies restored visibility + node identity + cap invariant
   */
  async function runOneSoakTick(expectFilterActive) {
    const tickNo = opCounters.ticksCompleted + 1;
    const {sc, layout1} = queryChain();
    if (!sc?.shadowRoot || !layout1?.shadowRoot) {
      throw new Error('Feed chain missing at tick ' + tickNo);
    }

    // Step 1: Append 1 new layout band (6 cards)
    const added = appendOneBand();
    let adPlain = added.cards[0];
    let adFlex = added.cards[1];
    let videoNormal = added.cards[2];
    let sponsoredTitle = added.cards[3];
    let onlyAd = added.cards[4];
    let onlyLabel = added.cards[5];
    let addedLayout = added.layout;

    // Step 2: Bidirectional in-place recycling on persistent initial hosts
    const pCard = layout1.shadowRoot.querySelector('#nativead-river-4');
    const nCard = layout1.shadowRoot.querySelector('#ce-sponsored-title');
    check(pCard === persistentNodes.get('nativead-river-4'), 'tick-pCard-identity-start', {tickNo});
    check(nCard === persistentNodes.get('ce-sponsored-title'), 'tick-nCard-identity-start', {tickNo});

    // 2a: promoted -> normal on #nativead-river-4
    pCard.removeAttribute('ad');
    pCard.shadowRoot.querySelector('a.ad-label[data-native-label]')?.remove();
    opCounters.recyclesPromotedToNormal += 1;
    opCounters.totalCardChanges += 1;

    // 2b: normal -> promoted on #ce-sponsored-title
    nCard.setAttribute('ad', '');
    const tmpRow = document.createElement('div');
    tmpRow.className = 'action-row soak-temp-label';
    tmpRow.innerHTML = '<a data-native-label="" class="ad-label" href="https://example.test/recycled">Sponsored</a>';
    nCard.shadowRoot.querySelector('.body').appendChild(tmpRow);
    opCounters.recyclesNormalToPromoted += 1;
    opCounters.totalCardChanges += 1;

    await settleFrame();

    // Verify appended cards + mid-recycle visibility & dimensions
    check(isCardVisible(adPlain) === !expectFilterActive, 'tick-added-adPlain-vis', {tickNo});
    check(isCardVisible(adFlex) === !expectFilterActive, 'tick-added-adFlex-vis', {tickNo});
    const vidRect = videoNormal.getBoundingClientRect();
    check(
      isCardVisible(videoNormal) && Math.round(vidRect.width) === 300 && Math.round(vidRect.height) === 304,
      'tick-added-same-size-video',
      {tickNo, w: Math.round(vidRect.width), h: Math.round(vidRect.height)},
    );
    check(isCardVisible(sponsoredTitle) === true, 'tick-added-sponsoredTitle-vis', {tickNo});
    check(isCardVisible(onlyAd) === true, 'tick-added-onlyAd-vis', {tickNo});
    check(isCardVisible(onlyLabel) === true, 'tick-added-onlyLabel-vis', {tickNo});
    check(isCardVisible(pCard) === true, 'tick-recycle-p2n-vis', {tickNo});
    check(isCardVisible(nCard) === !expectFilterActive, 'tick-recycle-n2p-vis', {tickNo});

    // Step 3: Move hidden promoted card (adFlex) out of target chain into #moved-card-container
    const movedHost = document.getElementById('moved-card-container');
    const adFlexRef = adFlex;
    movedHost.appendChild(adFlex);
    opCounters.movesOutOfChain += 1;
    opCounters.totalCardChanges += 1;

    await settleFrame();

    const movedOutInfo = describeCard(adFlex);
    check(
      adFlex === adFlexRef &&
        movedOutInfo.visible === true &&
        movedOutInfo.inlineDisplay === 'flex' &&
        movedOutInfo.inlineDisplayPriority === '' &&
        movedOutInfo.computedDisplay === 'flex',
      'tick-move-out-restored',
      {tickNo, movedOutInfo},
    );

    // Step 4: Move adFlex back into its band, restore recycled persistent nodes, and evict oldest band
    addedLayout.shadowRoot.appendChild(adFlex);
    opCounters.movesBackToChain += 1;
    opCounters.totalCardChanges += 1;

    // Restore #nativead-river-4 (normal -> promoted)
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
    opCounters.recyclesNormalToPromoted += 1;
    opCounters.totalCardChanges += 1;

    // Restore #ce-sponsored-title (promoted -> normal)
    nCard.removeAttribute('ad');
    nCard.shadowRoot.querySelector('.soak-temp-label')?.remove();
    opCounters.recyclesPromotedToNormal += 1;
    opCounters.totalCardChanges += 1;

    // Evict oldest band to maintain strict active card cap (alternate card-by-card vs whole-layout)
    evictOldestBandIfOverCap(tickNo % 2 === 1);

    // Simulate realistic scroll position movement
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const scrollTarget = maxScroll > 0 ? Math.round(((tickNo * 373) % 1000) / 1000 * maxScroll) : 0;
    window.scrollTo(0, scrollTarget);
    opCounters.scrollEvents += 1;

    await settleFrame();

    // Verify move-back, recycle restore, and exact DOM identity
    check(adFlex === adFlexRef && isCardVisible(adFlex) === !expectFilterActive, 'tick-move-back-refiltered', {tickNo});
    check(
      pCard === persistentNodes.get('nativead-river-4') && isCardVisible(pCard) === !expectFilterActive,
      'tick-recycle-p-restored',
      {tickNo},
    );
    check(
      nCard === persistentNodes.get('ce-sponsored-title') &&
        isCardVisible(nCard) === true &&
        nCard.style.getPropertyValue('display') === 'flex',
      'tick-recycle-n-restored',
      {tickNo, display: nCard.style.getPropertyValue('display')},
    );

    // Drop local references to dynamic nodes promptly
    added.cards.length = 0;
    adPlain = null;
    adFlex = null;
    videoNormal = null;
    sponsoredTitle = null;
    onlyAd = null;
    onlyLabel = null;
    addedLayout = null;

    opCounters.ticksCompleted += 1;
  }

  /**
   * Runs a deterministic paced chunk of ticks.
   * Both Paused and Enabled execute the exact same tick count on the same wall-clock cadence.
   */
  async function runPacedChunk({ticks, tickIntervalMs, expectFilterActive}) {
    const t0 = performance.now();
    let maxTickWorkMs = 0;
    let totalTickWorkMs = 0;
    let overrunTicks = 0;

    for (let i = 0; i < ticks; i += 1) {
      const tickStart = performance.now();
      await runOneSoakTick(expectFilterActive);
      const workMs = performance.now() - tickStart;
      totalTickWorkMs += workMs;
      if (workMs > maxTickWorkMs) maxTickWorkMs = workMs;

      const nextTarget = t0 + (i + 1) * tickIntervalMs;
      const waitMs = nextTarget - performance.now();
      if (waitMs > 1) {
        await sleepMs(waitMs);
      } else {
        overrunTicks += 1;
      }
    }

    return {
      ticksExecuted: ticks,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      avgTickWorkMs: Math.round((totalTickWorkMs / Math.max(1, ticks)) * 100) / 100,
      maxTickWorkMs: Math.round(maxTickWorkMs * 100) / 100,
      overrunTicks,
      opCounters: getOpCounters(),
      assertionFailureCount: opCounters.assertionFailureCount,
      assertionFailures: assertionFailures.slice(),
    };
  }

  /**
   * Read-only verification executed BEFORE sampling performance metrics at EVERY checkpoint.
   * Performs ZERO DOM mutations so quiescent/idle phases are never disturbed.
   */
  function verifyStageReadOnly({expectFilterActive, expectAtCap}) {
    const {ep, wvf, sc, layouts, layout1} = queryChain();
    const layersOpen = [
      Boolean(ep?.shadowRoot && ep.shadowRoot.mode === 'open'),
      Boolean(wvf?.shadowRoot && wvf.shadowRoot.mode === 'open'),
      Boolean(sc?.shadowRoot && sc.shadowRoot.mode === 'open'),
      Boolean(layout1?.shadowRoot && layout1.shadowRoot.mode === 'open'),
      Boolean(layout1?.shadowRoot?.querySelector('#nativead-river-3')?.shadowRoot?.mode === 'open'),
    ];
    const allFiveShadowLayersOpen = layersOpen.every(Boolean);

    let activeFeedCards = 0;
    let promotedCount = 0;
    let promotedHidden = 0;
    let promotedVisible = 0;
    let normalCount = 0;
    let normalVisible = 0;
    let normalHidden = 0;
    let sameSizeVideoCount = 0;
    let sameSizeVideoValid = 0;
    let connectedDomNodesApprox = 0;

    for (const layout of layouts) {
      if (!layout.shadowRoot) continue;
      for (const card of layout.shadowRoot.querySelectorAll('cs-responsive-card')) {
        if (!card.isConnected) continue;
        activeFeedCards += 1;
        const hasAd = card.hasAttribute('ad');
        const hasLabel = Boolean(card.shadowRoot?.querySelector('a.ad-label[data-native-label]'));
        const visible = isCardVisible(card);
        const isDualPromoted = hasAd && hasLabel;
        if (isDualPromoted) {
          promotedCount += 1;
          if (visible) promotedVisible += 1;
          else promotedHidden += 1;
        } else {
          normalCount += 1;
          if (visible) normalVisible += 1;
          else normalHidden += 1;
          if (card.getAttribute('media-type') === 'video') {
            sameSizeVideoCount += 1;
            const rect = card.getBoundingClientRect();
            if (visible && Math.round(rect.width) === 300 && Math.round(rect.height) === 304) {
              sameSizeVideoValid += 1;
            }
          }
        }
      }
    }

    // Verify persistent initial card identities and visibility
    const persistentChecks = {};
    for (const id of [
      'AA29nEUY',
      'nativead-river-3',
      'nativead-river-4',
      'ce-sponsored-title',
      'ce-only-ad-attr',
      'ce-only-native-label',
    ]) {
      const el = layout1?.shadowRoot?.querySelector('#' + CSS.escape(id)) || null;
      const info = describeCard(el);
      persistentChecks[id] = {
        present: Boolean(el),
        sameNode: Boolean(el && el === persistentNodes.get(id)),
        visible: info ? info.visible : false,
        inlineDisplay: info ? info.inlineDisplay : null,
        width: info ? info.width : 0,
        height: info ? info.height : 0,
      };
    }

    // Out-of-chain dual-signal card
    const outHost = document.getElementById('out-of-chain-host');
    const outLayout = outHost?.shadowRoot?.querySelector('#out-of-chain-layout') || null;
    const outCard = outLayout?.shadowRoot?.querySelector('#out-of-chain-dual-ad') || null;
    const outInfo = describeCard(outCard);
    const outOfChainCards = outCard && outCard.isConnected ? 1 : 0;

    // Moved-out-of-chain card
    const movedHost = document.getElementById('moved-card-container');
    const movedCardsList = movedHost ? Array.from(movedHost.querySelectorAll('cs-responsive-card')) : [];
    const movedCard = movedHost?.querySelector('#moved-out-persistent-ad') || null;
    const movedInfo = describeCard(movedCard);
    const movedOutCards = movedCardsList.filter((c) => c.isConnected).length;

    const totalConnectedCards = activeFeedCards + outOfChainCards + movedOutCards;
    connectedDomNodesApprox = document.querySelectorAll('*').length;

    const failures = [];
    if (!allFiveShadowLayersOpen) failures.push('five-shadow-layers-not-open');
    if (promotedHidden !== (expectFilterActive ? promotedCount : 0)) {
      failures.push('promoted-hidden-mismatch:' + promotedHidden + '/' + promotedCount);
    }
    if (normalHidden !== 0) {
      failures.push('normal-cards-falsely-hidden:' + normalHidden);
    }
    if (sameSizeVideoValid !== sameSizeVideoCount || sameSizeVideoCount === 0) {
      failures.push('same-size-video-mismatch:' + sameSizeVideoValid + '/' + sameSizeVideoCount);
    }
    if (!persistentChecks['AA29nEUY']?.sameNode || !persistentChecks['AA29nEUY']?.visible ||
        persistentChecks['AA29nEUY']?.width !== 300 || persistentChecks['AA29nEUY']?.height !== 304) {
      failures.push('AA29nEUY-invariant-failed');
    }
    for (const id of ['nativead-river-3', 'nativead-river-4', 'ce-sponsored-title', 'ce-only-ad-attr', 'ce-only-native-label']) {
      if (!persistentChecks[id]?.sameNode) failures.push('identity-changed:' + id);
    }
    if (persistentChecks['ce-sponsored-title']?.inlineDisplay !== 'flex') {
      failures.push('ce-sponsored-title-inline-display-lost:' + persistentChecks['ce-sponsored-title']?.inlineDisplay);
    }

    if (expectAtCap) {
      const expectedLayouts = 1 + MAX_DYNAMIC_BANDS;
      const expectedFeedCards = 6 + MAX_DYNAMIC_BANDS * 6;
      if (layouts.length !== expectedLayouts) {
        failures.push('layout-cap-mismatch:' + layouts.length + '!=' + expectedLayouts);
      }
      if (activeFeedCards !== expectedFeedCards) {
        failures.push('feed-card-cap-mismatch:' + activeFeedCards + '!=' + expectedFeedCards);
      }
      if (!outInfo || !outInfo.connected || !outInfo.visible || !outInfo.hasAdAttr || !outInfo.hasNativeLabel ||
          outCard !== persistentNodes.get('out-of-chain-dual-ad')) {
        failures.push('out-of-chain-dual-signal-failed');
      }
      if (!movedInfo || !movedInfo.connected || !movedInfo.visible ||
          movedInfo.inlineDisplay !== 'flex' || movedInfo.inlineDisplayPriority !== '' ||
          movedCard !== persistentNodes.get('moved-out-persistent-ad')) {
        failures.push('moved-out-persistent-card-failed');
      }
    }

    if (opCounters.assertionFailureCount > 0) {
      failures.push('tick-assertion-failures:' + opCounters.assertionFailureCount);
    }

    return {
      ok: failures.length === 0,
      failures,
      allFiveShadowLayersOpen,
      activeLayoutCount: layouts.length,
      activeFeedCards,
      outOfChainCards,
      movedOutCards,
      totalConnectedCards,
      promotedCount,
      promotedHidden,
      promotedVisible,
      normalCount,
      normalVisible,
      normalHidden,
      sameSizeVideoCount,
      sameSizeVideoValid,
      lightDomElements: connectedDomNodesApprox,
      persistentChecks,
      outOfChainCard: outInfo
        ? {...outInfo, sameNode: outCard === persistentNodes.get('out-of-chain-dual-ad')}
        : null,
      movedOutCard: movedInfo
        ? {...movedInfo, sameNode: movedCard === persistentNodes.get('moved-out-persistent-ad')}
        : null,
      fixtureStateSize: {
        persistentRegistrySize: persistentNodes.size,
        activeDynamicBandIdsLength: activeDynamicBandIds.length,
        weakProbeBufferLen: weakProbeCount,
        weakProbeBufferCap: MAX_WEAK_PROBES,
      },
      tickAssertionFailureCount: opCounters.assertionFailureCount,
      tickAssertionFailures: assertionFailures.slice(0, 10),
    };
  }

  function getOpCounters() {
    return {...opCounters};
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
    for (let i = 0; i < weakProbeCount; i += 1) {
      const p = weakProbes[i];
      if (!p) continue;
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
    return {
      sampledWindowCapacity: MAX_WEAK_PROBES,
      totalProbesRecorded: weakProbeCursor,
      sampledProbes: total,
      aliveNodes,
      aliveSentinels,
      byKind,
    };
  }

  window.__MSN_SOAK__ = {
    runRampUp,
    runOneSoakTick,
    runPacedChunk,
    verifyStageReadOnly,
    getOpCounters,
    getFilterStats,
    getWeakProbeSummary,
  };
})();
</script>
</body>
</html>`;
}
