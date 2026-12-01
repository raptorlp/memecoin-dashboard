# Pump Radar

A mobile-first, single-page dashboard for Logan to watch Solana meme coins on an iPhone. It is static HTML/CSS/JS — no build step, no backend, no API keys.

Open `index.html` on GitHub Pages (or any static host), then in Safari: Share → **Add to Home Screen**.

> Signals are automated heuristics from public market data. They are **not financial advice**, not guaranteed, and tokens can go to zero.

## Local preview

```bash
cd memecoin-dashboard
python3 -m http.server 8080
# then open http://127.0.0.1:8080/
```

## What’s in the tabs

| Tab | What you see |
| --- | --- |
| **Trending** | GeckoTerminal 1h trending Solana pools, enriched with DexScreener prices, buys/sells, liquidity, and socials. DexScreener “boosted” tokens are tagged (paid promotion, not organic trend). |
| **New** | Fresh Solana pools (many still on the Pump.fun bonding curve) plus recently updated DexScreener token profiles. |
| **Near grad** | Tokens still on the Pump.fun bonding curve (`dexId` = pumpfun), sorted by FDV. Graduation progress is **approximate** (~$69k FDV historically). Pump.fun’s official API is not readable from a browser page (CORS). |
| **Social** | Recent posts from r/SatoshiStreetBets, r/CryptoMoonShots, r/memecoins, r/solana, and r/pumpfun via the Arctic Shift public archive. Cashtags are linked when they match a loaded token. |
| **Watch** | **Heuristic picks** — the live top 10 momentum scores that pass liquidity / age / volume filters, auto-refreshed. **Pins** — coins you star; saved in `localStorage` on that phone and kept even if they drop off the auto list. |

Search filters the current list. Press Enter to query DexScreener (ticker or mint).

## Signals (how “buy / sell” zones are computed)

Each token gets a **0–100 momentum score** and a zone. The breakdown is visible on the card and under **Rules & exits**:

1. **Buy pressure (0–28)** — 5m and 1h buy vs sell transaction counts.
2. **Volume pace (0–22)** — whether 5-minute volume is running ahead of the 1-hour pace.
3. **Trend alignment (0–20)** — 5m / 1h / 24h percent change, including a “pullback” pattern (1h up, 5m cooled).
4. **Liquidity quality (0–18)** — USD liquidity and liquidity / market-cap ratio.
5. **Age (0–12)** — very new pairs score poorly; mid-age pairs score higher.

**Hard red flags** (called out in red, and they cap or exclude a token from auto-picks): liquidity under $5k, age under 10 minutes, liquidity under 3% of cap, one-sided flow on a brand-new coin, plus parabolic 5m pumps or sharp dumps.

**Zones**

- **Pullback / momentum buy zone** — rules line up and hard flags are absent. Suggested entry is near the current price.
- **Wait for pullback** — extended short-term move.
- **Caution / Avoid** — weak score or hard risk flags.

**Exits** are simple percentages from the *current* price: take-profit +50% and +100%, stop heuristic −25%. They are not predictions and ignore slippage, taxes, and rugs.

Auto watchlist picks **exclude** hard-risk / “Avoid” tokens and coins with almost no volume, so the list can be empty rather than filling with junk.

## Data sources (tested 1 Dec 2026, America/Los_Angeles)

Requests were made with an `Origin` of a third-party site (as a GitHub Pages page would send) and CORS headers were inspected.

| Source | Endpoint(s) | Live in this page? | Notes |
| --- | --- | --- | --- |
| **DexScreener API** | `https://api.dexscreener.com/token-profiles/latest/v1`, `/token-boosts/top/v1`, `/token-boosts/latest/v1`, `/tokens/v1/solana/{mints}`, `/token-pairs/v1/solana/{mint}`, `/latest/dex/search`, `/metas/trending/v1` | **Yes** | HTTP 200, `Access-Control-Allow-Origin: *`. Pair objects include price, mcap/FDV, liquidity, 5m/1h/6h/24h change, volume, buys/sells, `pairCreatedAt`, and `info.socials`. Rate limits: 60/min on profiles & boosts, 300/min on pairs/search/tokens. |
| **GeckoTerminal API** (CoinGecko) | `https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=1h`, `/networks/solana/new_pools`, `/networks/solana/dexes/pump-fun/pools` | **Yes** | HTTP 200, `Access-Control-Allow-Origin: *`. Public/keyless API is tightly rate-limited (~5–10 calls/min). The page refreshes every 25s and backs off if a feed 429s. Attribution is shown on the token sheet. `/dexes/pump-fun/new_pools` returned **404**; the network-wide `new_pools` and `dexes/pump-fun/pools` routes work. |
| **Pump.fun frontend API** | `https://frontend-api-v3.pump.fun/coins/new`, `/coins/top-runners`, `/coins/graduating`, `/coins/latest`, `/coins` | **No** | With a foreign `Origin`, the API returns **403** `{ "message": "Not allowed by CORS" }`. With `Origin: https://pump.fun`, `Access-Control-Allow-Origin` is **only** `https://pump.fun`, so a GitHub Pages site still cannot read it. `/coins/new` also 404’d under that origin (path may have changed). The dashboard therefore approximates new / near-graduation coins from GeckoTerminal `pump-fun` pools and DexScreener `dexId=pumpfun`, and links out to `https://pump.fun/coin/{mint}`. |
| **Reddit official JSON** | `https://www.reddit.com/r/{sub}/new.json`, `https://api.reddit.com/...`, `https://old.reddit.com/...` | **No** | From this environment: **403** HTML (bot/IP wall) and **no** `Access-Control-Allow-Origin`. Even from a home iPhone, the official JSON API is not CORS-open, so a static page on GitHub Pages cannot read it in Safari. |
| **Arctic Shift** (Reddit archive) | `https://arctic-shift.photon-reddit.com/api/posts/search?subreddit=...&limit=20&sort=desc` | **Yes** | HTTP 200, `Access-Control-Allow-Origin: *`. Confirmed working for r/SatoshiStreetBets, r/CryptoMoonShots, r/memecoins, r/solana, and r/pumpfun (the sub exists). Used only as a public archive; it can lag or omit removed posts. |
| **FOMO (fomo.family)** | `https://prod-api.fomo.family/...` | **No live tape** | FOMO is a **social trading app** (follow traders, trade pump.fun-style coins on mobile). Its official API requires a logged-in Bearer token and only allows CORS from `https://fomo.family` (unauthenticated calls returned 431 unauthorized). Independent `https://api.fomoapi.io` is CORS-open for `/health` but **data routes need an API key**. The dashboard therefore links to `https://fomo.family` and `https://fomo.family/tokens/solana/{mint}` instead of inventing a feed. |
| **X / Twitter** | — | **No live tape** | Official APIs need keys and a backend. Each coin has a deep link: `https://x.com/search?q=$TICKER&f=live`, plus official X/Twitter URLs when DexScreener lists them. |
| **Telegram** | — | **No live tape** | Same constraint. When DexScreener provides a `t.me` (or similar) link it is shown on the card / Rules sheet. |

## Files

```
index.html              Page shell, Apple web-app meta tags
styles.css              Dark, mobile-first layout (safe-area aware)
app.js                  Fetches, scoring, watchlist, UI
sw.js                   App-shell service worker (offline HTML/CSS/JS; APIs stay network-only)
manifest.webmanifest    Add-to-Home-Screen / standalone display
apple-touch-icon.png    iOS home-screen icon
favicon-32.png
icons/icon-192.png
icons/icon-512.png
README.md               This file
```

Watchlist pins are stored in `localStorage` key `pump-radar-pins-v1`. A last-good market snapshot is cached in `pump-radar-cache-v1` so the UI can come back up if a feed is down or you are briefly offline.

## Limits you should know

- This is a **viewer**, not a wallet, and it cannot place trades.
- Pump.fun “about to graduate” is estimated, not official.
- GeckoTerminal may return 429 if you refresh too often; the UI will show a warning and keep the last good data.
- X, Telegram, and FOMO activity are **links only**, not live streams.
- Anyone with the Pages URL can open the dashboard; it uses only public APIs.
