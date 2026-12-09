import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

export const DEFAULT_FIXTURE_PATH = fileURLToPath(
  new URL('./fixtures/synthetic.json', import.meta.url),
);

function assertCardShape(card, slotName) {
  assert.ok(card && typeof card === 'object', `${slotName} card must be an object`);
  assert.equal(typeof card.id, 'string', `${slotName} card id must be a string`);
  assert.ok(card.id.length > 0, `${slotName} card id must be non-empty`);
  assert.ok(
    card.expectedKind === 'promoted' || card.expectedKind === 'normal',
    `${card.id} expectedKind must be "promoted" or "normal"`,
  );
  assert.equal(typeof card.html, 'string', `${card.id} html must be a string`);
  assert.ok(card.html.trim().length > 0, `${card.id} html must be non-empty`);
  assert.ok(
    Number.isFinite(card.width) && card.width > 0 && Number.isFinite(card.height) && card.height > 0,
    `${card.id} width and height must be positive numbers`,
  );
}

export function validateFixture(fixture) {
  assert.ok(fixture && typeof fixture === 'object', 'Fixture must be an object');
  assert.equal(fixture.schemaVersion, 1, 'Fixture schemaVersion must be 1');
  assert.ok(Array.isArray(fixture.cards?.initial), 'Fixture cards.initial must be an array');
  assert.ok(Array.isArray(fixture.cards?.scroll), 'Fixture cards.scroll must be an array');

  const ids = new Set();
  for (const [slotName, list] of [
    ['initial', fixture.cards.initial],
    ['scroll', fixture.cards.scroll],
  ]) {
    for (const card of list) {
      assertCardShape(card, slotName);
      assert.ok(!ids.has(card.id), `Duplicate card id in fixture: ${card.id}`);
      ids.add(card.id);
    }
    assert.ok(
      list.some((c) => c.expectedKind === 'promoted'),
      `Fixture cards.${slotName} must contain at least one promoted card`,
    );
    assert.ok(
      list.some((c) => c.expectedKind === 'normal'),
      `Fixture cards.${slotName} must contain at least one normal card`,
    );
  }

  const allCards = [...fixture.cards.initial, ...fixture.cards.scroll];
  assert.ok(
    allCards.some((c) => c.counterexample === 'same-size-video' && c.expectedKind === 'normal'),
    'Fixture must include a normal counterexample with counterexample="same-size-video"',
  );
  assert.ok(
    allCards.some((c) => c.counterexample === 'sponsored-in-title' && c.expectedKind === 'normal'),
    'Fixture must include a normal counterexample with counterexample="sponsored-in-title"',
  );

  const p2n = fixture.recycleCases?.promotedToNormal;
  const n2p = fixture.recycleCases?.normalToPromoted;
  assert.ok(p2n && typeof p2n === 'object', 'Fixture must define recycleCases.promotedToNormal');
  assert.ok(n2p && typeof n2p === 'object', 'Fixture must define recycleCases.normalToPromoted');
  assert.ok(ids.has(p2n.targetCardId), `promotedToNormal targetCardId not found: ${p2n.targetCardId}`);
  assert.ok(ids.has(n2p.targetCardId), `normalToPromoted targetCardId not found: ${n2p.targetCardId}`);
  assert.equal(p2n.fromKind, 'promoted');
  assert.equal(p2n.toKind, 'normal');
  assert.equal(n2p.fromKind, 'normal');
  assert.equal(n2p.toKind, 'promoted');
  assert.equal(typeof p2n.html, 'string');
  assert.equal(typeof n2p.html, 'string');

  return fixture;
}

export async function loadFixture(fixturePath = DEFAULT_FIXTURE_PATH) {
  const raw = await readFile(fixturePath, 'utf8');
  return validateFixture(JSON.parse(raw));
}

/**
 * Renders the standalone local MSN replay page.
 * IMPORTANT: This page contains ZERO ad-hiding CSS or JS. Only an external
 * loaded extension (or an explicit test-only filter injected during harness
 * self-tests / negative controls) may hide any card.
 */
export function renderReplayHtml(fixture) {
  validateFixture(fixture);
  const safeJson = JSON.stringify(fixture).replaceAll('<', '\\u003c');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>MSN Feed Offline Replay (${fixture.synthetic ? 'Synthetic' : 'Real'} Fixture)</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font-family: system-ui, -apple-system, sans-serif;
      background: #f5f5f5;
      color: #111;
    }
    #feed-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 16px;
      align-items: flex-start;
    }
    .msn-card-host {
      display: block;
      background: #fff;
      border: 1px solid #ddd;
      border-radius: 8px;
      overflow: hidden;
    }
    .msn-card {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
    }
    .msn-card-media {
      height: 120px;
      background: #e4e8ee;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 13px;
    }
    .msn-card-body {
      padding: 10px 12px;
      flex: 1;
    }
    .msn-card-title {
      margin: 6px 0;
      font-size: 15px;
      line-height: 1.3;
    }
    .msn-ad-badge, .msn-publisher {
      font-size: 11px;
      font-weight: 600;
      color: #555;
    }
    .msn-card-meta {
      margin: 4px 0 0;
      font-size: 12px;
      color: #666;
    }
    #scroll-spacer {
      height: 1400px;
    }
    #scroll-sentinel {
      height: 40px;
      margin-top: 16px;
      font-size: 12px;
      color: #666;
    }
  </style>
</head>
<body>
  <header>
    <h1>MSN Feed Offline Replay</h1>
    <p id="fixture-meta" data-synthetic="${String(Boolean(fixture.synthetic))}">${fixture.synthetic ? 'Synthetic placeholder cards' : 'Captured MSN fixture'}</p>
  </header>
  <main id="feed-grid" role="feed"></main>
  <div id="scroll-spacer" aria-hidden="true"></div>
  <div id="scroll-sentinel">Scroll sentinel</div>
  <script>
    (() => {
      const FIXTURE = ${safeJson};
      const feedGrid = document.getElementById('feed-grid');
      const nodeRegistry = new Map();
      let scrollAppended = false;

      function createCardHost(card) {
        const host = document.createElement('div');
        host.className = 'msn-card-host';
        host.dataset.cardId = card.id;
        host.dataset.expectedKind = card.expectedKind;
        if (card.counterexample) host.dataset.counterexample = card.counterexample;
        host.style.width = card.width + 'px';
        host.style.height = card.height + 'px';
        host.innerHTML = card.html;
        nodeRegistry.set(card.id, host);
        return host;
      }

      for (const card of FIXTURE.cards.initial) {
        feedGrid.appendChild(createCardHost(card));
      }

      function appendScrollBatch() {
        if (scrollAppended) return false;
        scrollAppended = true;
        for (const card of FIXTURE.cards.scroll) {
          feedGrid.appendChild(createCardHost(card));
        }
        return true;
      }

      function onScrollCheck() {
        if (scrollAppended) return;
        const bottom = window.scrollY + window.innerHeight;
        if (bottom >= document.documentElement.scrollHeight - 200) {
          appendScrollBatch();
        }
      }
      window.addEventListener('scroll', onScrollCheck, {passive: true});

      function isElementVisible(el) {
        if (!el || !el.isConnected) return false;
        let cur = el;
        while (cur && cur.nodeType === 1) {
          const style = getComputedStyle(cur);
          if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            style.visibility === 'collapse' ||
            Number(style.opacity) === 0 ||
            cur.hidden
          ) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      function inspectCard(cardId) {
        const host = feedGrid.querySelector('[data-card-id="' + CSS.escape(cardId) + '"]');
        if (!host) return {id: cardId, present: false, visible: false};
        const article = host.firstElementChild;
        const rect = host.getBoundingClientRect();
        const titleEl = host.querySelector('.msn-card-title, h1, h2, h3');
        const visible = isElementVisible(host) && (!article || isElementVisible(article));
        return {
          id: cardId,
          present: true,
          visible,
          sameRegisteredNode: host === nodeRegistry.get(cardId),
          expectedKind: host.dataset.expectedKind || null,
          counterexample: host.dataset.counterexample || null,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          titleText: titleEl ? titleEl.textContent.trim() : '',
          display: getComputedStyle(host).display,
          articleDisplay: article ? getComputedStyle(article).display : null,
        };
      }

      function inspectAll() {
        const cards = {};
        for (const host of feedGrid.querySelectorAll('.msn-card-host')) {
          const id = host.dataset.cardId;
          cards[id] = inspectCard(id);
        }
        return {
          synthetic: Boolean(FIXTURE.synthetic),
          scrollAppended,
          cardOrder: Object.keys(cards),
          cards,
        };
      }

      function triggerScroll() {
        window.scrollTo(0, document.documentElement.scrollHeight);
        onScrollCheck();
        return scrollAppended;
      }

      function recycleCard(caseName) {
        const spec = FIXTURE.recycleCases[caseName];
        if (!spec) throw new Error('Unknown recycle case: ' + caseName);
        const host = nodeRegistry.get(spec.targetCardId);
        if (!host) throw new Error('Target card node not mounted: ' + spec.targetCardId);
        const beforeNode = host;
        // Mutate the EXACT SAME DOM host element in-place (virtualized list recycling)
        host.dataset.expectedKind = spec.toKind;
        host.innerHTML = spec.html;
        const afterNode = feedGrid.querySelector('[data-card-id="' + CSS.escape(spec.targetCardId) + '"]');
        return {
          caseName,
          cardId: spec.targetCardId,
          fromKind: spec.fromKind,
          toKind: spec.toKind,
          sameNode: beforeNode === afterNode && afterNode === host,
        };
      }

      window.__MSN_REPLAY__ = {
        inspectCard,
        inspectAll,
        triggerScroll,
        recycleCard,
        getFixtureMeta: () => ({
          synthetic: Boolean(FIXTURE.synthetic),
          source: FIXTURE.source,
        }),
      };
    })();
  </script>
</body>
</html>`;
}

export function expectedVisibilityMap(cards, filterActive) {
  const map = {};
  for (const card of cards) {
    map[card.id] = filterActive ? card.expectedKind !== 'promoted' : true;
  }
  return map;
}

export function assertFeedState(snapshot, expectedById, contextLabel) {
  assert.ok(snapshot && snapshot.cards, `[${contextLabel}] missing replay snapshot`);
  for (const [cardId, expectedVisible] of Object.entries(expectedById)) {
    const actual = snapshot.cards[cardId];
    assert.ok(actual && actual.present, `[${contextLabel}] expected card "${cardId}" to be present in DOM`);
    assert.equal(
      actual.visible,
      expectedVisible,
      `[${contextLabel}] card "${cardId}" (kind=${actual.expectedKind}, counterexample=${actual.counterexample || 'none'}) ` +
        `expected visible=${expectedVisible}, got visible=${actual.visible} (host display=${actual.display}, article display=${actual.articleDisplay})`,
    );
  }
}

export function assertCounterexampleInvariants(snapshot, fixture) {
  const promoted = fixture.cards.initial.find((c) => c.expectedKind === 'promoted');
  const video = fixture.cards.initial.find((c) => c.counterexample === 'same-size-video');
  const sponsoredTitle = fixture.cards.initial.find((c) => c.counterexample === 'sponsored-in-title');

  const pState = snapshot.cards[promoted.id];
  const vState = snapshot.cards[video.id];
  const sState = snapshot.cards[sponsoredTitle.id];

  assert.ok(pState?.present && vState?.present && sState?.present, 'Counterexample cards must be present');
  if (pState.visible && vState.visible) {
    assert.equal(
      vState.width,
      pState.width,
      `same-size-video card width (${vState.width}) must match promoted card width (${pState.width})`,
    );
    assert.equal(
      vState.height,
      pState.height,
      `same-size-video card height (${vState.height}) must match promoted card height (${pState.height})`,
    );
  }
  assert.match(
    sState.titleText,
    /\bSponsored\b/,
    `sponsored-in-title counterexample must contain "Sponsored" in title text, got "${sState.titleText}"`,
  );
}

export function assertRecycleResult({recycleInfo, cardSnapshot, expectedKind, expectedVisible, contextLabel}) {
  assert.equal(
    recycleInfo.sameNode,
    true,
    `[${contextLabel}] DOM node identity changed during recycle of "${recycleInfo.cardId}"`,
  );
  assert.equal(
    cardSnapshot.sameRegisteredNode,
    true,
    `[${contextLabel}] DOM node "${recycleInfo.cardId}" no longer matches original registered host element`,
  );
  assert.equal(
    cardSnapshot.expectedKind,
    expectedKind,
    `[${contextLabel}] recycled card "${recycleInfo.cardId}" expected kind="${expectedKind}", got "${cardSnapshot.expectedKind}"`,
  );
  assert.equal(
    cardSnapshot.visible,
    expectedVisible,
    `[${contextLabel}] recycled card "${recycleInfo.cardId}" (${recycleInfo.fromKind} -> ${recycleInfo.toKind}) ` +
      `expected visible=${expectedVisible}, got visible=${cardSnapshot.visible} (host display=${cardSnapshot.display}, article display=${cardSnapshot.articleDisplay})`,
  );
}

/**
 * TEST-ONLY filters injected exclusively via CDP during harness self-check
 * and negative-control runs. Never embedded in the replay page.
 */
export const TEST_ONLY_FILTERS = {
  // Correct test-only reference filter: hides only cards with explicit ad slot/badge,
  // and cleanly unhides a host node when recycled to normal content.
  reference: `(() => {
    const syncHost = (host) => {
      const isAd = Boolean(host.querySelector('[data-msn-ad-slot="true"], [data-ad-badge="true"]'));
      if (isAd) {
        host.style.setProperty('display', 'none', 'important');
      } else {
        host.style.removeProperty('display');
      }
    };
    const scan = () => {
      for (const host of document.querySelectorAll('.msn-card-host')) syncHost(host);
    };
    const start = () => {
      scan();
      new MutationObserver(() => scan()).observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
      });
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, {once: true});
    } else {
      start();
    }
  })();`,

  // Negative control #1: buggy heuristic that hides 300x250 video cards alongside ad slots
  // (falsely hides the same-size normal video counterexample).
  'bug-false-positive-size': `(() => {
    const scan = () => {
      for (const host of document.querySelectorAll('.msn-card-host')) {
        const rect = host.getBoundingClientRect();
        const isAd = Boolean(host.querySelector('[data-msn-ad-slot="true"]'));
        const isSameSizeVideo =
          Boolean(host.querySelector('[data-media-type="video"]')) &&
          Math.round(rect.width) === 300 &&
          Math.round(rect.height) === 250;
        if (isAd || isSameSizeVideo) {
          host.style.setProperty('display', 'none', 'important');
        } else {
          host.style.removeProperty('display');
        }
      }
    };
    const start = () => {
      scan();
      new MutationObserver(() => scan()).observe(document.documentElement, {childList: true, subtree: true});
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once: true});
    else start();
  })();`,

  // Negative control #2: buggy text matcher that hides any card whose text contains "Sponsored"
  // (falsely hides normal news with "Sponsored" in its headline).
  'bug-false-positive-text': `(() => {
    const scan = () => {
      for (const host of document.querySelectorAll('.msn-card-host')) {
        const isAd = Boolean(host.querySelector('[data-msn-ad-slot="true"]')) || /Sponsored/i.test(host.textContent || '');
        if (isAd) host.style.setProperty('display', 'none', 'important');
        else host.style.removeProperty('display');
      }
    };
    const start = () => {
      scan();
      new MutationObserver(() => scan()).observe(document.documentElement, {childList: true, subtree: true});
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once: true});
    else start();
  })();`,

  // Negative control #3: buggy filter that hides promoted nodes once, and NEVER unhides
  // the host element when virtualized list recycling swaps normal news into the same DOM node.
  'bug-stale-recycle': `(() => {
    const scan = () => {
      for (const host of document.querySelectorAll('.msn-card-host')) {
        if (host.querySelector('[data-msn-ad-slot="true"], [data-ad-badge="true"]')) {
          host.style.setProperty('display', 'none', 'important');
        }
      }
    };
    const start = () => {
      scan();
      new MutationObserver(() => scan()).observe(document.documentElement, {childList: true, subtree: true});
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once: true});
    else start();
  })();`,
};
