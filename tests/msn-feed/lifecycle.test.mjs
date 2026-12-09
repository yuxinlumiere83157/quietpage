import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {analyzeHeapSnapshot} from './heap-snapshot.mjs';
import {renderLifecycleReplayHtml} from './lifecycle-fixture.mjs';

describe('tests/msn-feed/heap-snapshot.mjs', () => {
  it('finds shortest strong retaining path and ignores weak edges', () => {
    // Minimal synthetic V8 heap snapshot with 4 nodes:
    // 0: (GC roots) --property:win--> 1: Window --property:hiddenCards--> 2: Set --element[0]--> 3: RemovedPromotedCardSentinel
    // Also a weak shortcut 0 --weak:weakRef--> 3 that MUST be ignored.
    const snapshot = {
      snapshot: {
        meta: {
          node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'],
          node_types: [['synthetic', 'object', 'closure'], 'string', 'number', 'number', 'number'],
          edge_fields: ['type', 'name_or_index', 'to_node'],
          edge_types: [['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'], 'string_or_number', 'node'],
        },
        node_count: 4,
        edge_count: 4,
      },
      nodes: [
        // idx 0: synthetic (GC roots), 2 edges
        0, 0, 1, 0, 2,
        // idx 1: object Window, 1 edge
        1, 1, 2, 64, 1,
        // idx 2: object Set, 1 edge
        1, 2, 3, 32, 1,
        // idx 3: object RemovedPromotedCardSentinel, 0 edges
        1, 3, 4, 24, 0,
      ],
      edges: [
        // from node 0: weak edge straight to node 3 (must be ignored!)
        6, 6, 3 * 5,
        // from node 0: property 'win' -> node 1
        2, 4, 1 * 5,
        // from node 1: property 'hiddenCards' -> node 2
        2, 5, 2 * 5,
        // from node 2: element [0] -> node 3
        1, 0, 3 * 5,
      ],
      strings: [
        '(GC roots)',
        'Window',
        'Set',
        'RemovedPromotedCardSentinel',
        'win',
        'hiddenCards',
        'weakRef',
      ],
    };

    const res = analyzeHeapSnapshot(snapshot, ['RemovedPromotedCardSentinel', 'MissingSentinel']);
    assert.equal(res.targets.MissingSentinel.count, 0);
    assert.equal(res.targets.RemovedPromotedCardSentinel.count, 1);
    const chain = res.targets.RemovedPromotedCardSentinel.samplePaths[0].path;
    assert.deepEqual(
      chain.map((step) => step.edgeFromParent),
      [null, 'property:win', 'property:hiddenCards', 'element:[0]'],
    );
    assert.equal(chain[chain.length - 1].node, 'object:RemovedPromotedCardSentinel@4');
  });
});

describe('tests/msn-feed/lifecycle-fixture.mjs', () => {
  it('renders 5-layer real fixture lifecycle page with zero built-in hiding rules and WeakRef probes', async () => {
    const html = await renderLifecycleReplayHtml({seed: 12345});
    assert.match(html, /<entry-point id="entry-point-hp-wc"/);
    assert.match(html, /window\.__MSN_LIFECYCLE__/);
    assert.match(html, /new WeakRef\(/);
    assert.doesNotMatch(html, /display\s*:\s*none/i);
    assert.doesNotMatch(html, /visibility\s*:\s*hidden/i);
  });
});
