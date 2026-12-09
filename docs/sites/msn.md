# MSN

Rule: [`rules/msn.json`](../../rules/msn.json). Fixtures: [`tests/fixtures/sites/msn/`](../../tests/fixtures/sites/msn/) (shortcut bar JSON) and [`tests/fixtures/sites/msn-feed/dom-fixture.html`](../../tests/fixtures/sites/msn-feed/dom-fixture.html) (news feed DOM).

## Shortcut bar

**Purpose.** Remove the sponsored tiles (for example Amazon.com, Booking.com, Temu) from the shortcut bar at the top of `https://www.msn.com/` while keeping ordinary tiles such as Outlook.com and Microsoft Store.

**Method.** `Response.prototype.json`, `Response.prototype.text` and `XMLHttpRequest` were instrumented before page scripts ran, and the page DOM (including open shadow roots) was searched for visible "Sponsored" labels. The labels under the shortcut tiles were matched to the data the page reads.

**Conclusion.**

- The tiles come from `GET https://assets.msn.com/resolver/api/resolve/v3/config/`, read with `Response.prototype.json()`, at `configs["MeStripeWC/default"].properties.tiles` (and `MeStripeWC/waterfall`).
- Sponsored tiles carry `"isAd": true` and `"subTitle": "Sponsored"`; ordinary tiles have neither field.
- The rule removes entries with `isAd === true`. The boolean is used instead of `subTitle`, which is display text and may be localized.
- `assets.msn.com` is not in the static block lists, so DNR does not affect it.

**Limitations.** Observed on `en-nz` only. That removing the `isAd` entries removes the corresponding tiles was confirmed by the offline replay and live control in [docs/testing.md](../testing.md), not by MSN documentation.

## News feed cards

**Purpose.** Hide sponsored cards in the news feed without hiding ordinary cards of the same size, and without leaving the feed in a broken state when cards are recycled.

**Method.** Traced upward from each visible "Sponsored" label to the element that frames exactly one card, across two independent cold loads and different scroll depths, and compared every attribute against the ordinary cards in the same grid segment.

**Conclusion.**

- The card lives behind five open shadow roots: `entry-point` → `waterfall-view-feed` → `cs-super-container` → `cs-responsive-feed-layout` → `cs-responsive-card`. All are `mode="open"`, so a content script can traverse them.
- `cs-responsive-card` is the only element that contains the whole sponsored card and nothing else; its parent holds the whole grid segment and must not be hidden.
- Two signals were stable across loads: the host attribute `cs-responsive-card[ad]`, and `a.ad-label[data-native-label]` inside the card's shadow root. Ordinary cards, including a same-size video card next to the sponsored ones, had neither.
- Card IDs (`nativead-river-N`), grid slots, telemetry positions, titles and links change between loads and are not used.
- The rule hides a card only when both signals match, and re-evaluates cards that the feed reuses for different content.

**Limitations.**

- Hidden cards keep their CSS grid slot (`grid-area: slotN`), so an empty cell remains where the card was.
- The sponsored cards observed were backfill ads; real-time-bidding ads from other advertisers were not observed and may use different markup.
- Only the English (`en-nz`) interface was checked. The English "Sponsored" text is never used as a signal.
