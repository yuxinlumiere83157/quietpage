# Site notes

Quietpage only adds a site rule when the promoted content can be told apart from ordinary content by signals observed on the live site. Each supported site has a short note on how its rule was derived; the sanitized fixtures and offline checks live under [`tests/fixtures/sites/`](../../tests/fixtures/sites/).

| Site | Rule | Note |
|---|---|---|
| MSN (`www.msn.com`) | JSON cleaning for the shortcut bar, Shadow DOM card filter for the news feed | [msn.md](msn.md) |
| Trade Me (`www.trademe.co.nz`) | CSS, Marketplace search gallery | [trademe.md](trademe.md) |
| Amazon Australia (`www.amazon.com.au`) | CSS, desktop search results | [amazon-au.md](amazon-au.md) |

## Selection criteria

A candidate site has to meet all of the following:

1. Publicly reachable without signing in.
2. Promoted entries carry an explicit label (for example "Sponsored") and appear next to ordinary entries of the same shape.
3. The promoted entries are not already removed by the static DNR rules (their content comes from the site's own hosts).
4. At least two independent signals separate promoted from ordinary entries, so that a rule does not depend on visible text alone.

All observations below were made in December 2026 with Microsoft Edge 158 (and Chrome 158 where noted) on Windows, in a fresh temporary profile, signed out, from New Zealand.

## Sites investigated but not supported

| Site | Finding |
|---|---|
| YouTube search | Same-origin search JSON contains promoted slots, but the page parses it with `Response.text()`, and the page structure changes often. Not pursued. |
| Yahoo home page | No same-origin feed requests; ads come from third-party hosts that the static DNR rules already cover. |
| Pinterest search | Signed-out search is gated (`gated: true`). Neither the page nor the `/resource/BaseSearchResource/get/` response (read via `XMLHttpRequest`) contained promoted entries. |
| Product Hunt | The page returned a Cloudflare challenge. Bot challenges are not bypassed; testing stopped at the challenge page. |
| Reddit | The home page returned a JavaScript challenge ("You've been blocked by network security"). Testing stopped at the challenge page; no rule was drafted. |
| Bilibili | Two loads with three scrolls each showed no visible ads in this region. |
| Bing search | Ad blocks were present in the DOM but already hidden without any extension in this environment. |
| DuckDuckGo | No "Sponsored", "Ad" or "Promoted" labels observed for a commercial query. |

A site listed here can be revisited if its behaviour changes; "not observed" is not a claim that the site has no ads.
