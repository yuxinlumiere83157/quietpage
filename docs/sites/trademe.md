# Trade Me

Rule: [`rules/trademe.json`](../../rules/trademe.json). Fixtures and offline check: [`tests/fixtures/sites/trademe/`](../../tests/fixtures/sites/trademe/).

**Purpose.** Hide the "Sponsored" listings that Trade Me mixes into Marketplace search results, while keeping ordinary, Featured and Super Featured listings.

**Method.** Searched for `laptop` (pages 1 and 2) and `iphone` with and without the extension loaded. The page's network reads were instrumented (including `Response.prototype.body` stream reads), and each visible "Sponsored" card was matched to its entry in the search response by listing ID, title, price and region.

**Findings.**

- The list comes from `https://api.trademe.co.nz/v1/search/general.json`, read as a stream (`Response.body` → `getReader()`), not with `Response.json()`.
- In the data, the only stable difference is an own, non-empty `Sponsored` object property on promoted entries. `PromotionId` appears on both promoted and ordinary entries, and `IsFeatured` / `IsSuperFeatured` mark paid styling of ordinary listings, so none of these can be used.
- In the page, a promoted card is a `tg-col.tm-display-s-listing__cards-flex` element with a direct `tm-sponsored-listings-tag` child, in the light DOM. Cards use flex wrapping, so hiding one leaves no gap.
- The static DNR rules block Trade Me's third-party trackers, but not `api.trademe.co.nz`, so the promoted listings were still shown with the extension loaded.

**Conclusion.** A CSS rule scoped to the gallery view is enough and needs no page script:

```css
div.tm-marketplace-search-results_results-gallery > tm-search-results.tm-search-results div.tm-search-results__container > tg-row.tm-search-results__row > tg-col.tm-display-s-listing__cards-flex:has(> tm-sponsored-listings-tag)
```

Cleaning the JSON stream would also work, but needs a streaming reader and an object-existence predicate that the runtime does not have; [`check.mjs`](../../tests/fixtures/sites/trademe/check.mjs) keeps a reference implementation and its negative cases for that approach.

**Limitations.**

- Only the Marketplace gallery view was checked. List view and the Motors, Property and Jobs sections were not.
- CSS hiding does not stop the page from downloading promoted listing images.
