import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_FIXTURE_PATH,
  assertCounterexampleInvariants,
  assertFeedState,
  assertRecycleResult,
  expectedVisibilityMap,
  loadFixture,
  renderReplayHtml,
  validateFixture,
} from './lib.mjs';

describe('tests/msn-feed/lib.mjs', () => {
  it('loads and validates the synthetic default fixture', async () => {
    const fixture = await loadFixture(DEFAULT_FIXTURE_PATH);
    assert.equal(fixture.synthetic, true);
    assert.equal(fixture.cards.initial.length, 4);
    assert.equal(fixture.cards.scroll.length, 2);
  });

  it('rejects malformed fixtures missing counterexamples or recycle cases', async () => {
    const valid = await loadFixture(DEFAULT_FIXTURE_PATH);

    const noVideo = structuredClone(valid);
    noVideo.cards.initial = noVideo.cards.initial.filter((c) => c.counterexample !== 'same-size-video');
    assert.throws(() => validateFixture(noVideo), /same-size-video/);

    const noSponsoredTitle = structuredClone(valid);
    noSponsoredTitle.cards.initial = noSponsoredTitle.cards.initial.filter(
      (c) => c.counterexample !== 'sponsored-in-title',
    );
    assert.throws(() => validateFixture(noSponsoredTitle), /sponsored-in-title/);

    const dupId = structuredClone(valid);
    dupId.cards.scroll[0].id = dupId.cards.initial[0].id;
    assert.throws(() => validateFixture(dupId), /Duplicate card id/);
  });

  it('renders standalone replay HTML without any built-in ad-hiding rules', async () => {
    const fixture = await loadFixture(DEFAULT_FIXTURE_PATH);
    const html = renderReplayHtml(fixture);
    assert.match(html, /window\.__MSN_REPLAY__/);
    assert.doesNotMatch(html, /display\s*:\s*none/i);
    assert.doesNotMatch(html, /visibility\s*:\s*hidden/i);
  });

  it('catches individual card false-positive hiding and missed promoted hiding', async () => {
    const fixture = await loadFixture(DEFAULT_FIXTURE_PATH);
    const expected = expectedVisibilityMap(fixture.cards.initial, true);

    const makeSnapshot = (overrides = {}) => ({
      cards: {
        'initial-promoted': {id: 'initial-promoted', present: true, visible: false, expectedKind: 'promoted', counterexample: null, display: 'none', articleDisplay: 'flex', width: 300, height: 250, titleText: 'Ad'},
        'initial-normal': {id: 'initial-normal', present: true, visible: true, expectedKind: 'normal', counterexample: null, display: 'block', articleDisplay: 'flex', width: 300, height: 250, titleText: 'News'},
        'counterexample-same-size-video': {id: 'counterexample-same-size-video', present: true, visible: true, expectedKind: 'normal', counterexample: 'same-size-video', display: 'block', articleDisplay: 'flex', width: 300, height: 250, titleText: 'Video'},
        'counterexample-sponsored-title': {id: 'counterexample-sponsored-title', present: true, visible: true, expectedKind: 'normal', counterexample: 'sponsored-in-title', display: 'block', articleDisplay: 'flex', width: 300, height: 250, titleText: 'Watchdog reviews Sponsored content rules'},
        ...overrides,
      },
    });

    assertFeedState(makeSnapshot(), expected, 'ok');
    assertCounterexampleInvariants(makeSnapshot(), fixture);

    // False positive: normal same-size video card hidden
    assert.throws(
      () =>
        assertFeedState(
          makeSnapshot({
            'counterexample-same-size-video': {
              id: 'counterexample-same-size-video',
              present: true,
              visible: false,
              expectedKind: 'normal',
              counterexample: 'same-size-video',
              display: 'none',
              articleDisplay: 'flex',
            },
          }),
          expected,
          'false-positive',
        ),
      /counterexample-same-size-video.*expected visible=true, got visible=false/,
    );

    // Missed ad: promoted card still visible
    assert.throws(
      () =>
        assertFeedState(
          makeSnapshot({
            'initial-promoted': {
              id: 'initial-promoted',
              present: true,
              visible: true,
              expectedKind: 'promoted',
              counterexample: null,
              display: 'block',
              articleDisplay: 'flex',
            },
          }),
          expected,
          'missed-ad',
        ),
      /initial-promoted.*expected visible=false, got visible=true/,
    );
  });

  it('catches stale hidden state and changed DOM identity on node recycling', () => {
    assertRecycleResult({
      recycleInfo: {cardId: 'initial-promoted', fromKind: 'promoted', toKind: 'normal', sameNode: true},
      cardSnapshot: {sameRegisteredNode: true, expectedKind: 'normal', visible: true, display: 'block', articleDisplay: 'flex'},
      expectedKind: 'normal',
      expectedVisible: true,
      contextLabel: 'ok-recycle',
    });

    // Stale hidden after promoted -> normal recycle
    assert.throws(
      () =>
        assertRecycleResult({
          recycleInfo: {cardId: 'initial-promoted', fromKind: 'promoted', toKind: 'normal', sameNode: true},
          cardSnapshot: {sameRegisteredNode: true, expectedKind: 'normal', visible: false, display: 'none', articleDisplay: 'flex'},
          expectedKind: 'normal',
          expectedVisible: true,
          contextLabel: 'stale-recycle',
        }),
      /initial-promoted.*expected visible=true, got visible=false/,
    );

    // DOM node replaced instead of recycled
    assert.throws(
      () =>
        assertRecycleResult({
          recycleInfo: {cardId: 'initial-promoted', fromKind: 'promoted', toKind: 'normal', sameNode: false},
          cardSnapshot: {sameRegisteredNode: false, expectedKind: 'normal', visible: true, display: 'block', articleDisplay: 'flex'},
          expectedKind: 'normal',
          expectedVisible: true,
          contextLabel: 'node-replaced',
        }),
      /DOM node identity changed/,
    );
  });
});
