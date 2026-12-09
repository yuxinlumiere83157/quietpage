# Amazon Australia

Rule: [`rules/amazon_au.json`](../../rules/amazon_au.json). Fixture and offline check: [`tests/fixtures/sites/amazon-au/`](../../tests/fixtures/sites/amazon-au/).

**Purpose.** Hide sponsored product cards and two kinds of full-width sponsored modules in Amazon AU desktop search results, without touching ordinary results.

**Method.** Loaded `/s?k=wireless+headphones` (pages 1 and 2) and `/s?k=laptop+stand` in independent fresh profiles, with and without the extension, and compared every promoted card against the ordinary cards in the same grid.

**Findings.**

- Results are server-rendered into the light DOM inside `div.s-main-slot.s-result-list` (a CSS grid). Each card is a direct child `div[data-component-type="s-search-result"]`.
- Promoted cards carry two dedicated signals: the class `.AdHolder` on the card and the label link `a.puis-sponsored-label-text` inside it. Across five loads, 12 of 60 cards per page had both signals and no ordinary card had either.
- `[data-component-type="sp-sponsored-result"]`, often suggested elsewhere, matched nothing on this site.
- The static DNR rules block `aax-fe.amazon-adsystem.com`, but the promoted cards are part of the first-party HTML and stayed visible.
- Hiding the promoted cards lets ordinary cards move up and fill the grid; no empty cells remain.
- A later pass added two full-width `s-widget` modules inside the same list: a sponsored recommendation carousel (`[data-component-type="s-searchgrid-carousel"]` plus `a.s-widget-sponsored-label-text`) and a Sponsored Brands single-product video (`[data-component-type="sbv-video-single-product"]` plus `span.puis-sponsored-label-text`).

**Conclusion.** Three CSS selectors, each requiring two signals, scoped to direct children of the result list. The first one covers product cards:

```css
div.s-main-slot.s-result-list > div[data-component-type="s-search-result"].AdHolder:has(a.puis-sponsored-label-text)
```

The fixture includes the cases a looser rule would get wrong: an "Amazon's Choice" card, an ordinary card whose title contains "Sponsored", cards with only one of the two signals, unlabelled carousels and videos, and look-alike elements outside the result list. All of them must stay visible.

**Limitations.**

- Desktop search on `www.amazon.com.au` only; other Amazon domains and mobile layouts are out of scope.
- Other full-width modules and some "Sponsored" text on page 2 do not carry both signals and are left alone.
- Ad delivery varies by time and session, so a live run can have no samples for a category; see [docs/testing.md](../testing.md).
